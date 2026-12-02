/**
 * The browser side of the brand's preset questions: legacy (null presets)
 * keeps every built-in list; a brand's presets replace them on every surface.
 */
import { describe, expect, it } from "vitest"
import { SUGGESTIONS, nextSuggestions, suggestionsFor } from "./api"
import { COMPOSER_HINTS, BRAND_FIRST_HINT, composerHintFor } from "./composer-hints"
import { NEUTRAL_PRESETS, dockExampleHint, firstPreset, presetSetFor, tourStepBody, tryHint, withNeutralFill, type AskPresets } from "./presets"
import { boardDockHints } from "@/features/boards/components/BoardAskPanel"
import { PULSE_HINTS, pulseDockHints } from "@/features/pulse/components/PulseDock"

const PRESETS: AskPresets = {
  landing: [
    "What is the repeat customer share for the last 30 days?",
    "Which categories led net sales over the last two weeks?",
    "What were the top 10 products by net sales this month?",
    "How has the average order value moved over the last 8 weeks?",
    "Which products had the most discount last month?",
  ],
  board: ["Which categories led net sales over the last two weeks?"],
  tile: ["What does this number mean for the business?", "What should I do about it?"],
  pulse: ["What else should this report include?"],
  newBoard: ["Create a board of category net sales for the last two weeks"],
  boardEdit: ["add a tile with this week's top categories by net sales", "show only the top 10 products by net sales"],
  actions: ["What should I do first today?", "Which of these are one problem?"],
  tour: ["Which categories led net sales over the last two weeks?"],
  dockExample: ["Why did net sales drop?"],
  whatsapp: ["How did we do yesterday?"],
}

const RETAIL = /\b(?:stores?|stock|margin|network|floor space)\b/i

describe("legacy (no presets) keeps the built-in lists", () => {
  it("suggestionsFor / nextSuggestions use SUGGESTIONS", () => {
    expect(suggestionsFor("none", 0)).toEqual(SUGGESTIONS.none!.slice(0, 4))
    expect(suggestionsFor("none", 0, presetSetFor(null, "none"))).toEqual(SUGGESTIONS.none!.slice(0, 4))
    expect(nextSuggestions([], "board", 0, null).questions).toEqual(suggestionsFor("board", 0))
  })

  it("the composer, tour, docks and new-board seed keep their legacy copy", () => {
    expect(composerHintFor(0, false)).toBe(COMPOSER_HINTS[0])
    expect(tourStepBody("ask-composer", "legacy body", null)).toBe("legacy body")
    expect(dockExampleHint(null, "legacy example")).toBe("legacy example")
    expect(firstPreset(null, "newBoard", "legacy seed")).toBe("legacy seed")
    expect(boardDockHints(null)[1]).toMatch(/funnel tile/)
  })
})

describe("a brand's presets replace every surface", () => {
  it("the Ask landing and follow-up starters read the brand's sets", () => {
    const landing = suggestionsFor("none", 0, presetSetFor(PRESETS, "none"))
    expect(landing).toEqual(PRESETS.landing.slice(0, 4))
    for (const q of landing) expect(q).not.toMatch(RETAIL)
    expect(presetSetFor(PRESETS, "tile")).toEqual(PRESETS.tile)
    expect(presetSetFor(PRESETS, "new-board")).toEqual(PRESETS.newBoard)
    expect(presetSetFor(PRESETS, "unknown-kind")).toEqual(PRESETS.landing)
    // The ghost text is the first suggestion, so it is the brand's too.
    expect(nextSuggestions([], "none", 0, presetSetFor(PRESETS, "none")).questions[0]).toBe(PRESETS.landing[0])
  })

  it("the composer's first hint names what every brand has", () => {
    expect(composerHintFor(0, true)).toBe(BRAND_FIRST_HINT)
    expect(composerHintFor(0, true)).not.toMatch(/inventory|campaign/i)
    expect(composerHintFor(1, true)).toBe(COMPOSER_HINTS[1])
  })

  it("the tour's Ask step, the docks and the new-board seed use the brand's examples", () => {
    expect(tourStepBody("ask-composer", "legacy", PRESETS)).toBe(
      "Try: which categories led net sales over the last two weeks? Munim answers with the numbers, then explains.",
    )
    expect(tourStepBody("sidebar", "Everything lives here", PRESETS)).toBe("Everything lives here")
    expect(dockExampleHint(PRESETS, "legacy")).toBe('"Why did net sales drop?" — data questions work here too')
    expect(firstPreset(PRESETS, "newBoard", "legacy")).toBe(PRESETS.newBoard[0])
    const hints = boardDockHints(PRESETS)
    expect(hints.join(" ")).not.toMatch(/funnel/i)
    expect(hints).toContain(`"Add a tile with this week's top categories by net sales"`)
  })

  it("tryHint quotes the list as the docks' empty line", () => {
    expect(tryHint(PRESETS.actions)).toBe("Try: “What should I do first today” or “Which of these are one problem”.")
    expect(tryHint(["One?"])).toBe("Try: “One”.")
    expect(tryHint(["A?", "B?", "C?"])).toBe("Try: “A”, “B”, or “C”.")
    expect(tryHint([])).toBe("")
  })
})

describe("neutral presets (brand loading, failed, or an empty single-example surface)", () => {
  // No store names, no rupee or count figures, no retail-chain concepts.
  const NOT_NEUTRAL = /\b(?:stores?|stock|margin|network|floor space|sq ?ft|ageing|frozen|baseline|targets?|sessions?|conversion|campaigns?)\b|₹|\d{3,}|Koramangala|Yelahanka|Jayanagar|Indiranagar|Whitefield|Malleshwaram/i

  it("every neutral question names only what every Shopify brand has", () => {
    for (const [surface, qs] of Object.entries(NEUTRAL_PRESETS)) {
      expect(qs.length, surface).toBeGreaterThan(0)
      for (const q of qs) expect(q, `${surface}: ${q}`).not.toMatch(NOT_NEUTRAL)
    }
  })

  it("while loading, every surface reads the neutral set, never the retail chain's", () => {
    const landing = suggestionsFor("none", 0, presetSetFor(NEUTRAL_PRESETS, "none"))
    expect(landing).toEqual(NEUTRAL_PRESETS.landing.slice(0, 4))
    expect(nextSuggestions([], "none", 0, presetSetFor(NEUTRAL_PRESETS, "none")).questions[0]).toBe(NEUTRAL_PRESETS.landing[0])
    expect(tourStepBody("ask-composer", "Try: which store is below its baseline this week?", NEUTRAL_PRESETS)).not.toMatch(RETAIL)
    expect(firstPreset(NEUTRAL_PRESETS, "newBoard", "gift-hamper sell-through by store")).not.toMatch(RETAIL)
    for (const h of boardDockHints(NEUTRAL_PRESETS)) expect(h).not.toMatch(RETAIL)
  })

  it("withNeutralFill fills empty single-example surfaces, keeps empty question lists, and leaves legacy null", () => {
    expect(withNeutralFill(null)).toBeNull()
    const empty = { ...PRESETS, tour: [], dockExample: [], newBoard: [], boardEdit: [], actions: [], landing: [] }
    const filled = withNeutralFill(empty)!
    expect(filled.tour).toEqual(NEUTRAL_PRESETS.tour)
    expect(filled.dockExample).toEqual(NEUTRAL_PRESETS.dockExample)
    expect(filled.newBoard).toEqual(NEUTRAL_PRESETS.newBoard)
    expect(filled.actions).toEqual(NEUTRAL_PRESETS.actions)
    expect(filled.landing).toEqual([])
    expect(filled.whatsapp).toEqual(PRESETS.whatsapp)
    expect(withNeutralFill(PRESETS)).toEqual(PRESETS)
  })
})

describe("pulse dock hints", () => {
  it("legacy keeps PULSE_HINTS; a brand loses the stock examples", () => {
    expect(pulseDockHints(null)).toBe(PULSE_HINTS)
    const brand = pulseDockHints(PRESETS)
    for (const h of brand) expect(h).not.toMatch(/availability|days of cover/i)
    expect(brand[brand.length - 1]).toContain(PRESETS.dockExample[0])
  })
})
