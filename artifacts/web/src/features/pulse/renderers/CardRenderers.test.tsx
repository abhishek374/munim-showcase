import { render, screen } from "@testing-library/react"
import { describe, it, expect } from "vitest"
import { CardRender, hasReactRendition } from "./CardRenderers"
import {
  webLiveWatchText,
  websiteCloseText,
  type WebLiveWatchModel,
  type WebsiteCloseModel,
} from "@workspace/pulse-web-flow-text"

const BRIEF = {
  latest: "2026-08-08",
  prevDay: "2026-08-07",
  monthElapsedPct: 25.8,
  channels: [
    { label: "Overall", sales: 11_700_000, vsForecast: 6.7, last7Avg: 9_800_000,
      vsSameWeekdays: 10.1, mtd: 97_000_000, target: 116_200_000, targetAchievedPct: 83.5 },
  ],
  rows: [
    { name: "Yelahanka", vsTargetPct: -10.6 },
    { name: "Indiranagar", vsTargetPct: 4.2 },
  ],
}

describe("digest card renderers", () => {
  it("draws a card it has a React rendition for", () => {
    render(<CardRender renderer="brief:overall" model={BRIEF} />)
    expect(screen.getByText("Overall")).toBeInTheDocument()
    // The store read comes from the model's rows, not a second derivation.
    expect(screen.getByText(/1 of 2 stores are behind target pace, worst Yelahanka/)).toBeInTheDocument()
  })

  /**
   * The rule the whole two-rendition design rests on: an unrenderable card
   * shows NOTHING here so the caller falls back to the server PNG. Substituting
   * a different card is the exact failure this replaces.
   */
  it("returns null for an unknown renderer rather than substituting a card", () => {
    const { container } = render(<CardRender renderer="not:a-real-card" model={BRIEF} />)
    expect(container).toBeEmptyDOMElement()
    expect(hasReactRendition("not:a-real-card")).toBe(false)
    expect(hasReactRendition("brief:overall")).toBe(true)
    expect(hasReactRendition(undefined)).toBe(false)
  })

  /**
   * 29-Aug: an answer card in the digest is the CHAT rendition plus one
   * honest "as of" line. 3-Sep (Abhishek): narrowed by the pulse card shape
   * standard — ONE visual, exactly what was asked. A stat band that sits
   * above a table is dropped on the card (features/pulse/lib/card-shape.ts);
   * the prose and the as-of line stay.
   */
  it("draws answer:chat as the chat table with the prose and an as-of note — no stat band above a table", () => {
    const model = {
      question: "How did the network trade on the latest day?",
      asOf: "2026-08-29",
      answer: {
        answer: "The network generated ₹1.17Cr in net sales, beating the baseline by +5.4%.",
        stats: [{ label: "Net Sales", value: "₹1.17Cr" }],
        tableData: [{ Store: "Koramangala", "Net Sales": "₹1.42Cr" }],
      },
    }
    render(<CardRender renderer="answer:chat" model={model} />)
    expect(hasReactRendition("answer:chat")).toBe(true)
    expect(screen.getByText(/network generated ₹1.17Cr/)).toBeInTheDocument()
    // Only the table header — the stat pill above the table is the extra
    // visual the shape standard removes.
    expect(screen.getAllByText("Net Sales")).toHaveLength(1)
    expect(screen.queryByText("₹1.17Cr", { selector: "*:not(p)" })).toBeNull()
    expect(screen.getByText("Koramangala")).toBeInTheDocument()
    expect(screen.getByText(/Numbers as of 2026-08-29/)).toBeInTheDocument()
  })

  it("says the answer is missing rather than drawing a different card", () => {
    render(<CardRender renderer="answer:chat" model={{ question: "q", answer: null }} />)
    expect(screen.getByText("This card's answer is missing.")).toBeInTheDocument()
  })

  /**
   * The refreshed shape (30-Aug): table leads, the regenerated 1–2 line note
   * sits UNDER it, and the creation-day prose is suppressed — stale prose
   * above fresh numbers was the defect.
   */
  it("renders a fresh model table-first with the note below and no stale prose", () => {
    const model = {
      question: "frozen capital by store",
      asOf: "2026-08-30",
      note: "Yelahanka leads frozen capital at ₹21.3L across 11 stores.",
      answer: {
        answer: "STALE CREATION-DAY PROSE — must not render",
        tableData: [{ Store: "Yelahanka", "Frozen Capital": "₹21.3L", "Freeable by Transfer": "—" }],
      },
    }
    render(<CardRender renderer="answer:chat" model={model} />)
    expect(screen.getByText("Yelahanka")).toBeInTheDocument()
    expect(screen.getByText("Freeable by Transfer")).toBeInTheDocument()
    expect(screen.getByText(/Yelahanka leads frozen capital/)).toBeInTheDocument()
    expect(screen.getByTestId("answer-card-as-of")).toHaveTextContent("Data up to 30 Aug 2026")
    expect(screen.queryByText(/STALE CREATION-DAY PROSE/)).toBeNull()
  })

  /**
   * Web Live Watch and Website Performance Close are WhatsApp-TEXT-first
   * (see cards/web-flow-live-watch.ts / web-flow-close.ts's module docs) —
   * the digest panel had no rendition for either renderer until this REGISTRY
   * entry existed, which is what made "No data captured for this card" show
   * up for a card that computes correctly (DraftTilePreview/DigestCardPreview
   * fell through to AnswerCardPreview, built for a different card shape).
   *
   * These two cases assert the rendered card shows the message text VERBATIM
   * — from `webLiveWatchText`/`websiteCloseText` in
   * @workspace/pulse-web-flow-text, the exact function api-server calls to
   * build the real WhatsApp send — so the digest and the send can never
   * quietly disagree.
   */
  it("draws web-flow:live-watch as the WhatsApp message text, verbatim", () => {
    const model: WebLiveWatchModel = {
      hour: 14,
      weekday: "Tuesday",
      date: "2026-09-02",
      siteUp: true,
      checkoutUp: false,
      downProbes: ["checkout"],
      sessions: { actual: 4200, baseline: 4000 },
      netSales: { actual: 610_000, baseline: 700_000 },
      orders: { actual: 210, baseline: 240 },
      conversion: { actual: 3.1, baseline: 4.4 },
      funnelStages: [
        { stage: "session_to_view", label: "Session → view", actualRatePct: 62, baselineRatePct: 63, impactInr: -2_000 },
        { stage: "view_to_cart", label: "View → cart", actualRatePct: 18, baselineRatePct: 19, impactInr: -1_500 },
        { stage: "cart_to_checkout", label: "Cart → checkout", actualRatePct: 40, baselineRatePct: 55, impactInr: -32_000 },
        { stage: "checkout_to_purchase", label: "Checkout → purchase", actualRatePct: 70, baselineRatePct: 72, impactInr: -900 },
      ],
      worstStage: { stage: "cart_to_checkout", label: "Cart → checkout", actualRatePct: 40, baselineRatePct: 55, impactInr: -32_000 },
      paymentIssue: { gateway: "Razorpay", failureRatePct: 18, totalExposureInr: 32_000 },
    }
    const expectedText = webLiveWatchText(model)
    // Sanity: this fixture is not the "all clear" one-liner — it exercises
    // the multi-line conclusion → evidence → action shape.
    expect(expectedText.split("\n").length).toBeGreaterThan(3)

    render(<CardRender renderer="web-flow:live-watch" model={model} />)
    expect(hasReactRendition("web-flow:live-watch")).toBe(true)
    expect(
      screen.getByText((_, node) => node?.tagName.toLowerCase() === "p" && node.textContent === expectedText),
    ).toBeDefined()
    // A spot check on the individual lines, so a future change to the join
    // character (e.g. \n -> <br>) fails loudly here instead of only in the
    // exact-match assertion above.
    expect(screen.getByText(/checkout DOWN/)).toBeInTheDocument()
    expect(screen.getByText(/Razorpay failures elevated to 18%/)).toBeInTheDocument()
  })

  it("draws web-flow:close as the WhatsApp message text, verbatim", () => {
    const window = {
      netSales: { actual: 9_400_000, baseline: 8_800_000 },
      sessions: { actual: 41_000, baseline: 39_500 },
      conversionPct: { actual: 3.8, baseline: 4.1 },
      ordersPerPurchasingSession: { actual: 1.1, baseline: 1.1 },
      onlineAov: { actual: 2_150, baseline: 2_080 },
      orders: { actual: 1712, baseline: 1780 },
      revenuePerSession: { actual: 229, baseline: 222 },
    }
    const model: WebsiteCloseModel = {
      yesterday: window,
      last7: window,
      actions: [
        { kind: "payment", line: "Razorpay failures cost an estimated ₹18k yesterday", impactInr: 18_000 },
        { kind: "mobile", line: "Mobile checkout drop-off widened vs desktop", impactInr: 9_000 },
      ],
    }
    const expectedText = websiteCloseText(model)
    expect(expectedText).toContain("Website Close · Yesterday")

    render(<CardRender renderer="web-flow:close" model={model} />)
    expect(hasReactRendition("web-flow:close")).toBe(true)
    expect(
      screen.getByText((_, node) => node?.tagName.toLowerCase() === "p" && node.textContent === expectedText),
    ).toBeDefined()
  })
})
