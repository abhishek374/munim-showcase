/**
 * Print preparation (16-Sep-2026, second and third real prints): the runtime
 * half of board print. What the DOM must look like before the browser
 * snapshots it — print mode on, lazy SKU thumbnails loading, deferred tiles
 * awake, over-wide tables fitted to their container, tiles that fit a sheet
 * marked to print unbroken — and that none of it can hold a print up.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  PRINT_CONTENT_WIDTH_VAR,
  PRINT_KEEP_WHOLE_FRACTION,
  PRINT_MODE_ATTR,
  PRINT_PREPARE_EVENT,
  PRINT_TABLE_ZOOM_VAR,
  awaitImages,
  awaitTilesSettled,
  eagerLoadImages,
  enterPrintMode,
  exitPrintMode,
  finishPrint,
  fitTables,
  markKeepWhole,
  pageBox,
  parsePageBox,
  preparePrint,
  preparePrintSync,
  printRoot,
} from "./print-prepare"

afterEach(() => {
  document.body.innerHTML = ""
  document.head.querySelectorAll("style[data-test]").forEach((s) => s.remove())
  exitPrintMode(document)
  vi.useRealTimers()
})

function mount(html: string): HTMLElement {
  document.body.innerHTML = `<div data-print-root>${html}</div>`
  return printRoot(document)
}

/** jsdom lays nothing out; give an element the box the test needs. */
function withHeight(el: HTMLElement, px: number) {
  Object.defineProperty(el, "offsetHeight", { value: px, configurable: true })
}
function withWidth(el: Element, px: number) {
  Object.defineProperty(el, "getBoundingClientRect", {
    value: () => ({ width: px, height: 0, top: 0, left: 0, right: px, bottom: 0, x: 0, y: 0, toJSON: () => ({}) }),
    configurable: true,
  })
}

const MM = 96 / 25.4

describe("parsePageBox", () => {
  it("reads a sheet keyword and a uniform margin", () => {
    const box = parsePageBox("A4", "12mm")!
    expect(box.width).toBeCloseTo(210 * MM, 3)
    expect(box.height).toBeCloseTo(297 * MM, 3)
    expect(box.contentWidth).toBeCloseTo((210 - 24) * MM, 3)
    expect(box.contentHeight).toBeCloseTo((297 - 24) * MM, 3)
  })

  it("is case-insensitive and knows Letter — the sheet the Windows driver substituted", () => {
    const box = parsePageBox("letter", "0.5in")!
    expect(box.width).toBeCloseTo(8.5 * 96, 3)
    expect(box.height).toBeCloseTo(11 * 96, 3)
    expect(box.contentHeight).toBeCloseTo(10 * 96, 3)
  })

  it("honours landscape and explicit lengths", () => {
    const l = parsePageBox("A4 landscape", "10mm 20mm")!
    expect(l.width).toBeCloseTo(297 * MM, 3)
    expect(l.height).toBeCloseTo(210 * MM, 3)
    expect(l.contentWidth).toBeCloseTo((297 - 40) * MM, 3)
    expect(l.contentHeight).toBeCloseTo((210 - 20) * MM, 3)
    const e = parsePageBox("100mm 200mm", "")!
    expect(e.contentWidth).toBeCloseTo(100 * MM, 3)
    expect(e.contentHeight).toBeCloseTo(200 * MM, 3)
  })

  it("returns null for `auto` or nothing, so the caller decides the fallback", () => {
    expect(parsePageBox("auto", "12mm")).toBeNull()
    expect(parsePageBox("", "12mm")).toBeNull()
  })
})

describe("pageBox", () => {
  it("reads the document's own @page rule through the CSSOM", () => {
    const style = document.createElement("style")
    style.setAttribute("data-test", "")
    style.textContent = "@page { size: letter; margin: 10mm; }"
    document.head.appendChild(style)
    const box = pageBox(document)
    // jsdom's CSSOM may or may not parse @page; either the rule is read, or
    // the declared A4 mirror is used — never a third thing.
    if (box.source === "page-rule") {
      expect(box.width).toBeCloseTo(8.5 * 96, 3)
      expect(box.contentHeight).toBeCloseTo(11 * 96 - 20 * MM, 3)
    } else {
      expect(box.width).toBeCloseTo(210 * MM, 3)
      expect(box.contentHeight).toBeCloseTo((297 - 24) * MM, 3)
    }
  })

  it("falls back to the stylesheet's declared A4/12mm when no @page rule can be read", () => {
    const box = pageBox(document)
    expect(box.source).toBe("fallback")
    expect(box.contentWidth).toBeCloseTo((210 - 24) * MM, 3)
    expect(box.contentHeight).toBeCloseTo((297 - 24) * MM, 3)
  })
})

describe("enterPrintMode / exitPrintMode", () => {
  it("sets the mode attribute and the column width from the page box, and clears both", () => {
    const box = enterPrintMode(document)
    expect(document.documentElement.hasAttribute(PRINT_MODE_ATTR)).toBe(true)
    expect(document.documentElement.style.getPropertyValue(PRINT_CONTENT_WIDTH_VAR)).toBe(
      `${Math.round(box.contentWidth)}px`,
    )
    exitPrintMode(document)
    expect(document.documentElement.hasAttribute(PRINT_MODE_ATTR)).toBe(false)
    expect(document.documentElement.style.getPropertyValue(PRINT_CONTENT_WIDTH_VAR)).toBe("")
  })
})

describe("printRoot", () => {
  it("finds the AppLayout print root and falls back to body", () => {
    document.body.innerHTML = "<p>no root</p>"
    expect(printRoot(document)).toBe(document.body)
    const root = mount("<p>x</p>")
    expect(root.hasAttribute("data-print-root")).toBe(true)
  })
})

describe("eagerLoadImages", () => {
  it("flips every lazy image under the root to eager and returns them", () => {
    const root = mount(
      '<img src="a.png" loading="lazy"><img src="b.png" loading="lazy"><img src="c.png" loading="eager">',
    )
    const flipped = eagerLoadImages(root)
    expect(flipped).toHaveLength(2)
    expect(Array.from(root.querySelectorAll("img")).map((i) => i.getAttribute("loading"))).toEqual([
      "eager",
      "eager",
      "eager",
    ])
  })
})

describe("awaitImages", () => {
  it("resolves at once when every image is already complete", async () => {
    const root = mount('<img src="a.png">')
    const img = root.querySelector("img")!
    Object.defineProperty(img, "complete", { value: true })
    await expect(awaitImages([img], 5_000)).resolves.toBeUndefined()
  })

  it("resolves when the pending images decode", async () => {
    const root = mount('<img src="a.png">')
    const img = root.querySelector("img")!
    Object.defineProperty(img, "complete", { value: false })
    img.decode = vi.fn(() => Promise.resolve())
    await expect(awaitImages([img], 5_000)).resolves.toBeUndefined()
    expect(img.decode).toHaveBeenCalledTimes(1)
  })

  it("never hangs on an image that neither loads nor fails: the timeout wins", async () => {
    vi.useFakeTimers()
    const root = mount('<img src="a.png">')
    const img = root.querySelector("img")!
    Object.defineProperty(img, "complete", { value: false })
    img.decode = vi.fn(() => new Promise<void>(() => {}))
    const done = vi.fn()
    void awaitImages([img], 300).then(done)
    await vi.advanceTimersByTimeAsync(299)
    expect(done).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2)
    expect(done).toHaveBeenCalledTimes(1)
  })

  it("treats a broken image (decode rejects) as done, not as a failure", async () => {
    const root = mount('<img src="a.png">')
    const img = root.querySelector("img")!
    Object.defineProperty(img, "complete", { value: false })
    img.decode = vi.fn(() => Promise.reject(new Error("broken")))
    await expect(awaitImages([img], 5_000)).resolves.toBeUndefined()
  })
})

describe("awaitTilesSettled", () => {
  it("resolves once the last loading skeleton is gone", async () => {
    vi.useFakeTimers()
    const root = mount('<div data-board-tile-loading="true"></div>')
    const done = vi.fn()
    void awaitTilesSettled(root, 5_000).then(done)
    await vi.advanceTimersByTimeAsync(250)
    expect(done).not.toHaveBeenCalled()
    root.innerHTML = "<table></table>"
    await vi.advanceTimersByTimeAsync(150)
    expect(done).toHaveBeenCalledTimes(1)
  })

  it("gives up after the bound so a stalled query cannot block the print", async () => {
    vi.useFakeTimers()
    const root = mount('<div data-board-tile-loading="true"></div>')
    const done = vi.fn()
    void awaitTilesSettled(root, 500).then(done)
    await vi.advanceTimersByTimeAsync(700)
    expect(done).toHaveBeenCalledTimes(1)
  })
})

describe("fitTables", () => {
  // Third real print: the 14-day store table spilled its last column past
  // the card edge under a blanket 0.78, while narrow tables shrank for
  // nothing. Each table is scaled by its own container-over-content ratio,
  // and only if it overflows.
  it("scales a table wider than its container by exactly the ratio, and leaves a fitting one at full size", () => {
    const root = mount(
      '<div id="wide-box"><table id="wide"></table></div><div id="ok-box"><table id="ok"></table></div>',
    )
    withWidth(root.querySelector("#wide-box")!, 700)
    withWidth(root.querySelector("#wide")!, 1000)
    withWidth(root.querySelector("#ok-box")!, 700)
    withWidth(root.querySelector("#ok")!, 700)
    expect(fitTables(root)).toBe(1)
    const wide = root.querySelector<HTMLElement>("#wide")!
    const ok = root.querySelector<HTMLElement>("#ok")!
    expect(wide.style.getPropertyValue(PRINT_TABLE_ZOOM_VAR)).toBe("0.7")
    expect(ok.style.getPropertyValue(PRINT_TABLE_ZOOM_VAR)).toBe("")
  })

  it("subtracts the container's padding, rounds the ratio down, and never goes below 0.3", () => {
    const root = mount('<div id="box" style="padding-left: 10px; padding-right: 10px"><table id="t"></table></div>')
    withWidth(root.querySelector("#box")!, 720)
    withWidth(root.querySelector("#t")!, 1013)
    fitTables(root)
    // (720 − 20) / 1013 = 0.691… → 0.69
    expect(root.querySelector<HTMLElement>("#t")!.style.getPropertyValue(PRINT_TABLE_ZOOM_VAR)).toBe("0.69")
    withWidth(root.querySelector("#t")!, 5000)
    fitTables(root)
    expect(root.querySelector<HTMLElement>("#t")!.style.getPropertyValue(PRINT_TABLE_ZOOM_VAR)).toBe("0.3")
  })

  it("re-measures from full size each time: a table that stopped overflowing loses its zoom", () => {
    const root = mount('<div id="box"><table id="t" style="--print-table-zoom: 0.5"></table></div>')
    withWidth(root.querySelector("#box")!, 700)
    withWidth(root.querySelector("#t")!, 600)
    expect(fitTables(root)).toBe(0)
    expect(root.querySelector<HTMLElement>("#t")!.style.getPropertyValue(PRINT_TABLE_ZOOM_VAR)).toBe("")
  })

  it("leaves an unlaid-out table alone (jsdom, hidden tiles: zero widths)", () => {
    const root = mount("<div><table></table></div>")
    expect(fitTables(root)).toBe(0)
  })
})

describe("markKeepWhole", () => {
  it("marks tiles that fit the given height and leaves taller ones free to flow", () => {
    const root = mount(
      '<section data-print-tile id="fits"></section><section data-print-tile id="tall"></section><section data-print-tile id="unlaid"></section>',
    )
    withHeight(root.querySelector("#fits")!, 800)
    withHeight(root.querySelector("#tall")!, 801)
    expect(markKeepWhole(root, 800)).toBe(1)
    expect(root.querySelector("#fits")!.hasAttribute("data-print-keep")).toBe(true)
    expect(root.querySelector("#tall")!.hasAttribute("data-print-keep")).toBe(false)
    // A tile with no layout (height 0) is not assumed short.
    expect(root.querySelector("#unlaid")!.hasAttribute("data-print-keep")).toBe(false)
  })

  it("is idempotent: a tile that grew since the last print loses its mark", () => {
    const root = mount('<section data-print-tile data-print-keep></section>')
    withHeight(root.querySelector("section")!, 3000)
    markKeepWhole(root, 800)
    expect(root.querySelector("section")!.hasAttribute("data-print-keep")).toBe(false)
  })
})

describe("preparePrintSync", () => {
  it("enters print mode, wakes deferred tiles, fits, marks and starts lazy images — all synchronously", () => {
    const root = mount(
      '<section data-print-tile id="card"></section><section data-print-tile id="long"></section><img src="a.png" loading="lazy">',
    )
    const page = pageBox(document)
    // The card that split on the third print fits a sheet; the 3,000px
    // snapshot tile does not.
    withHeight(root.querySelector("#card")!, page.contentHeight * PRINT_KEEP_WHOLE_FRACTION)
    withHeight(root.querySelector("#long")!, page.contentHeight * PRINT_KEEP_WHOLE_FRACTION + 1)
    const woke = vi.fn(() => document.documentElement.hasAttribute(PRINT_MODE_ATTR))
    window.addEventListener(PRINT_PREPARE_EVENT, woke)
    const imgs = preparePrintSync(document)
    window.removeEventListener(PRINT_PREPARE_EVENT, woke)
    expect(woke).toHaveBeenCalledTimes(1)
    // Print mode was on before the tiles were told to wake.
    expect(woke.mock.results[0]!.value).toBe(true)
    expect(root.querySelector("#card")!.hasAttribute("data-print-keep")).toBe(true)
    expect(root.querySelector("#long")!.hasAttribute("data-print-keep")).toBe(false)
    expect(imgs).toHaveLength(1)
    expect(imgs[0]!.getAttribute("loading")).toBe("eager")
  })
})

describe("preparePrint / finishPrint", () => {
  it("stays in print mode until finishPrint, which undoes every mark and zoom", async () => {
    const root = mount(
      '<section data-print-tile></section><div id="box"><table id="t"></table></div><img src="a.png" loading="lazy">',
    )
    withHeight(root.querySelector("section")!, 200)
    withWidth(root.querySelector("#box")!, 700)
    withWidth(root.querySelector("#t")!, 1400)
    const img = root.querySelector("img")!
    Object.defineProperty(img, "complete", { value: true })
    await preparePrint(document)
    expect(document.documentElement.hasAttribute(PRINT_MODE_ATTR)).toBe(true)
    expect(root.querySelector("section")!.hasAttribute("data-print-keep")).toBe(true)
    expect(root.querySelector<HTMLElement>("#t")!.style.getPropertyValue(PRINT_TABLE_ZOOM_VAR)).toBe("0.5")

    finishPrint(document)
    expect(document.documentElement.hasAttribute(PRINT_MODE_ATTR)).toBe(false)
    expect(root.querySelector("[data-print-keep]")).toBeNull()
    expect(root.querySelector<HTMLElement>("#t")!.style.getPropertyValue(PRINT_TABLE_ZOOM_VAR)).toBe("")
  })

  it("picks up lazy images that deferred tiles brought with them after waking", async () => {
    const root = mount("<div id='late'></div>")
    window.addEventListener(
      PRINT_PREPARE_EVENT,
      () => {
        root.querySelector("#late")!.innerHTML = '<img src="late.png" loading="lazy">'
      },
      { once: true },
    )
    await preparePrint(document)
    expect(root.querySelector("img")!.getAttribute("loading")).toBe("eager")
  })
})
