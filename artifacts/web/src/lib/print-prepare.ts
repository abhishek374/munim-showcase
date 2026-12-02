/**
 * Print preparation — what has to be TRUE ABOUT THE DOM before the browser
 * snapshots it for print. index.css's PRINT block is the layout half (what
 * hides, how tiles fragment, how tables and charts fit the sheet); this is the
 * runtime half, and it exists because these things cannot be fixed by CSS
 * alone (16-Sep-2026, second and third real prints of Sales Deep Dive):
 *
 *   1. Lazy images. Every SKU thumbnail is `<img loading="lazy">`, and a lazy
 *      image below the fold has never been fetched when the print starts —
 *      both PDFs from the second print showed the bordered 30px boxes with
 *      nothing inside. Flipping `loading` to eager is enough for a Ctrl+P
 *      print to start the fetch; the menu print goes further and awaits
 *      decode before it opens the dialog.
 *   2. Deferred tiles. SpecBoard mounts a tile's body only once it nears the
 *      viewport (useTileVisible); a skeleton must never print. The event below
 *      tells every deferred tile to mount now.
 *   3. Which tiles print unbroken. `break-inside: avoid` on every tile is what
 *      produced the first print's fifteen blank sheets (a monolithic tile
 *      taller than a page was pushed whole to a fresh one and clipped). The
 *      right unit is a tile that FITS a sheet: it begins on a fresh sheet if
 *      it has to; a taller one flows. That is a measurement against the page
 *      box, so it is made here, per print.
 *   4. Which tables need scaling, and by how much. A fixed factor was wrong
 *      both ways on the third print: the 14-day store table still spilled its
 *      last column past the card edge, and narrow tables were shrunk for
 *      nothing. Each table is now measured against its own container and
 *      scaled only if it overflows, only as much as it overflows.
 *
 * PRINT MODE. Measuring 3 and 4 on screen is only honest if the screen is
 * laid out the way the print will be: `preparePrintSync` puts the document
 * into print mode — `html[data-printing]` — under which index.css caps the
 * board's page wrapper at the page box's content width (screen media only;
 * in print the browser's own page width applies) and gives tables their
 * print typography (wrap, padding, the per-table zoom). Everything is then
 * measured at the width and type the print will use. `beforeprint` is
 * synchronous and runs before the print layout, so this holds for Ctrl+P as
 * well as for the menu print; `afterprint` (`finishPrint`) leaves the mode.
 *
 * The page box is read from the stylesheet's own `@page` rule through the
 * CSSOM, never assumed here. It is the box Chrome's "Save as PDF" lays out
 * (595×842pt on every real print so far); a driver that overrides the paper
 * (Windows' "Microsoft Print to PDF" printed US Letter once) makes the sheet
 * ~6% shorter and ~3% wider than declared — the keep-whole fraction absorbs
 * the first, and a wider sheet only leaves a fitted table with room to spare.
 */

/** Dispatched on `window` when a print is about to happen; deferred tiles mount on it. */
export const PRINT_PREPARE_EVENT = "munim:print-prepare"

/** Attribute on <html> while the document is in print mode (index.css keys on it). */
export const PRINT_MODE_ATTR = "data-printing"
/** Custom property on <html> carrying the page box's content width, in px. */
export const PRINT_CONTENT_WIDTH_VAR = "--print-content-width"
/** Custom property set per <table> that overflows its container; index.css applies it as `zoom`. */
export const PRINT_TABLE_ZOOM_VAR = "--print-table-zoom"

/**
 * A tile whose print-mode height is at most this fraction of the page box's
 * content height is asked to print unbroken (`data-print-keep` →
 * `break-inside: avoid`). Under 1 for two reasons: charts re-measure only in
 * the menu print (a Ctrl+P print scales them to the column, which can add
 * height), and the driver may deliver a sheet one size shorter than the
 * declared one (Letter is 0.935 of A4's printable height). A tile measured
 * over this stays breakable — an unbreakable box taller than a sheet is
 * pushed to a fresh sheet and split anyway, wasting the rest of the one
 * before it.
 */
export const PRINT_KEEP_WHOLE_FRACTION = 0.85

/** Bounds on how long a menu print waits — a print must never hang on a slow image or query. */
export const PRINT_WAIT_TILES_MS = 5_000
export const PRINT_WAIT_IMAGES_MS = 4_000

const CSS_PX_PER_MM = 96 / 25.4
const CSS_PX_PER_IN = 96

/** ISO/North-American sheet sizes the `@page size` keyword can name, portrait, in mm. */
const PAGE_SIZE_KEYWORDS: Record<string, [number, number]> = {
  a3: [297, 420],
  a4: [210, 297],
  a5: [148, 210],
  b4: [250, 353],
  b5: [176, 250],
  letter: [215.9, 279.4],
  legal: [215.9, 355.6],
  ledger: [279.4, 431.8],
  "jis-b4": [257, 364],
  "jis-b5": [182, 257],
}

export interface PageBox {
  /** Sheet width / height in CSS px. */
  width: number
  height: number
  /** Sheet minus the @page margins — what content can occupy. */
  contentWidth: number
  contentHeight: number
  /** Where the numbers came from: the stylesheet's @page rule, or the mirror of it below. */
  source: "page-rule" | "fallback"
}

/**
 * The `@page` rule index.css declares, mirrored for the one case where the
 * CSSOM cannot be read (a stylesheet served cross-origin, which this app's
 * bundled CSS never is). This is the app's own declaration, not a guess at
 * the printer's paper; keep it equal to the `@page` block in index.css.
 */
const DECLARED_PAGE = { size: "A4", margin: "12mm" }

function lengthToPx(token: string): number | null {
  const m = /^(-?\d*\.?\d+)(mm|cm|in|px|pt|q)?$/i.exec(token.trim())
  if (!m) return null
  const n = Number(m[1])
  switch ((m[2] ?? "px").toLowerCase()) {
    case "mm":
      return n * CSS_PX_PER_MM
    case "cm":
      return n * 10 * CSS_PX_PER_MM
    case "q":
      return (n / 4) * CSS_PX_PER_MM
    case "in":
      return n * CSS_PX_PER_IN
    case "pt":
      return (n / 72) * CSS_PX_PER_IN
    default:
      return n
  }
}

/**
 * Parses a `@page { size; margin }` pair into a page box. `size` may be a
 * sheet keyword with an optional orientation ("A4", "letter landscape") or
 * one or two lengths ("210mm 297mm"); `margin` one to four lengths in CSS
 * order. Returns null when `size` is not something a sheet can be made of
 * ("auto", empty) — the caller then decides what to fall back to.
 */
export function parsePageBox(size: string, margin: string): Omit<PageBox, "source"> | null {
  const tokens = size.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return null
  let width: number | null = null
  let height: number | null = null
  let landscape = false
  const lengths: number[] = []
  for (const t of tokens) {
    if (t === "landscape") landscape = true
    else if (t === "portrait") landscape = false
    else if (PAGE_SIZE_KEYWORDS[t]) {
      const [w, h] = PAGE_SIZE_KEYWORDS[t]!
      width = w * CSS_PX_PER_MM
      height = h * CSS_PX_PER_MM
    } else {
      const px = lengthToPx(t)
      if (px == null) return null
      lengths.push(px)
    }
  }
  if (lengths.length === 1) width = height = lengths[0]!
  else if (lengths.length >= 2) [width, height] = [lengths[0]!, lengths[1]!]
  if (width == null || height == null || width <= 0 || height <= 0) return null
  if (landscape && height > width) [width, height] = [height, width]

  const m = margin
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(lengthToPx)
  const [top, right, bottom, left] =
    m.length === 0 || m.some((v) => v == null)
      ? [0, 0, 0, 0]
      : m.length === 1
        ? [m[0]!, m[0]!, m[0]!, m[0]!]
        : m.length === 2
          ? [m[0]!, m[1]!, m[0]!, m[1]!]
          : m.length === 3
            ? [m[0]!, m[1]!, m[2]!, m[1]!]
            : [m[0]!, m[1]!, m[2]!, m[3]!]
  return {
    width,
    height,
    contentWidth: Math.max(0, width - (left! + right!)),
    contentHeight: Math.max(0, height - (top! + bottom!)),
  }
}

/**
 * The page box the document's own stylesheets declare, read through the
 * CSSOM (the last readable `@page` rule wins, as in the cascade). Falls back
 * to the declaration index.css carries when no rule can be read.
 */
export function pageBox(doc: Document = document): PageBox {
  let found: Omit<PageBox, "source"> | null = null
  const visit = (rules: CSSRuleList) => {
    for (const rule of Array.from(rules)) {
      if (rule.type === CSSRule.PAGE_RULE) {
        const style = (rule as CSSPageRule).style
        const parsed = parsePageBox(style.getPropertyValue("size"), style.getPropertyValue("margin"))
        if (parsed) found = parsed
      } else if ("cssRules" in rule) {
        visit((rule as CSSGroupingRule).cssRules)
      }
    }
  }
  for (const sheet of Array.from(doc.styleSheets)) {
    try {
      visit(sheet.cssRules)
    } catch {
      // A cross-origin stylesheet hides its rules; nothing of ours lives there.
    }
  }
  if (found) return { ...(found as Omit<PageBox, "source">), source: "page-rule" }
  return { ...parsePageBox(DECLARED_PAGE.size, DECLARED_PAGE.margin)!, source: "fallback" }
}

export function printRoot(doc: Document = document): HTMLElement {
  return doc.querySelector<HTMLElement>("[data-print-root]") ?? doc.body
}

/** Put the document into print mode: the attribute index.css keys on, and the column width it caps to. */
export function enterPrintMode(doc: Document = document): PageBox {
  const box = pageBox(doc)
  doc.documentElement.style.setProperty(PRINT_CONTENT_WIDTH_VAR, `${Math.round(box.contentWidth)}px`)
  doc.documentElement.setAttribute(PRINT_MODE_ATTR, "")
  return box
}

export function exitPrintMode(doc: Document = document): void {
  doc.documentElement.removeAttribute(PRINT_MODE_ATTR)
  doc.documentElement.style.removeProperty(PRINT_CONTENT_WIDTH_VAR)
}

/** Every lazy image under `root` becomes eager; returns them so a caller can await decode. */
export function eagerLoadImages(root: ParentNode): HTMLImageElement[] {
  const imgs = Array.from(root.querySelectorAll<HTMLImageElement>('img[loading="lazy"]'))
  // The attribute, not the `loading` IDL property: the property is what the
  // attribute reflects in a browser, and jsdom has no such property at all.
  for (const img of imgs) img.setAttribute("loading", "eager")
  return imgs
}

/**
 * Resolves once every image has decoded, failed, or `timeoutMs` has passed.
 * A broken image rejects decode and is simply left hidden (its onError
 * already handles that); it must not hold the print.
 */
export function awaitImages(imgs: HTMLImageElement[], timeoutMs: number): Promise<void> {
  const pending = imgs.filter((img) => !img.complete)
  if (pending.length === 0) return Promise.resolve()
  const decoded = Promise.allSettled(
    pending.map((img) => (typeof img.decode === "function" ? img.decode() : Promise.resolve())),
  ).then(() => undefined)
  return Promise.race([decoded, sleep(timeoutMs)])
}

/** Resolves once no tile under `root` is still showing its loading skeleton, or after `timeoutMs`. */
export function awaitTilesSettled(root: ParentNode, timeoutMs: number): Promise<void> {
  const stillLoading = () => root.querySelector("[data-board-tile-loading]") != null
  if (!stillLoading()) return Promise.resolve()
  return new Promise((resolve) => {
    const started = Date.now()
    const tick = () => {
      if (!stillLoading() || Date.now() - started >= timeoutMs) resolve()
      else setTimeout(tick, 100)
    }
    setTimeout(tick, 100)
  })
}

/**
 * Scales every table that is wider than its container, and only those, to
 * exactly fit it. Must run in print mode, so the container has the print
 * column's width and the cells their print typography. Each table is first
 * reset to full size, then measured: a table narrower than its container
 * sits at 100% width and needs nothing; one whose minimum content width
 * exceeds the container has that width for its box, and the ratio between
 * the two is its zoom (rounded down a hundredth so a rounding hair cannot
 * spill). Two layouts in total — one batch of resets, one batch of reads —
 * however many tables there are. Returns how many were scaled.
 */
export function fitTables(root: ParentNode): number {
  const tables = Array.from(root.querySelectorAll<HTMLTableElement>("table"))
  for (const table of tables) table.style.removeProperty(PRINT_TABLE_ZOOM_VAR)
  const needs = tables.map((table) => table.getBoundingClientRect().width)
  let fitted = 0
  tables.forEach((table, i) => {
    const container = table.parentElement
    if (!container) return
    const need = needs[i]!
    const cs = getComputedStyle(container)
    const avail =
      container.getBoundingClientRect().width - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0)
    if (!(need > 0) || !(avail > 0) || need <= avail) return
    const zoom = Math.max(0.3, Math.floor((avail / need) * 100) / 100)
    table.style.setProperty(PRINT_TABLE_ZOOM_VAR, String(zoom))
    fitted++
  })
  return fitted
}

/**
 * Marks every tile no taller than `maxPx` to print unbroken and clears the
 * mark on the rest. Returns how many were marked. Measured in print mode,
 * so the height is the tile's height at the print column's width.
 */
export function markKeepWhole(root: ParentNode, maxPx: number): number {
  let kept = 0
  root.querySelectorAll<HTMLElement>("[data-print-tile]").forEach((tile) => {
    const h = tile.offsetHeight
    if (h > 0 && h <= maxPx) {
      tile.setAttribute("data-print-keep", "")
      kept++
    } else {
      tile.removeAttribute("data-print-keep")
    }
  })
  return kept
}

/** The two measurements, in the order that matters: a scaled table changes its tile's height. */
function measureAndMark(root: ParentNode, box: PageBox): void {
  fitTables(root)
  markKeepWhole(root, box.contentHeight * PRINT_KEEP_WHOLE_FRACTION)
}

/**
 * The synchronous part — everything that is safe and useful inside a
 * `beforeprint` handler (Ctrl+P, the browser's own menu): enter print mode,
 * wake deferred tiles, fit the tables, decide which tiles keep whole, start
 * every lazy image loading. Returns the images so an async caller can wait
 * for them.
 */
export function preparePrintSync(doc: Document = document): HTMLImageElement[] {
  const box = enterPrintMode(doc)
  const root = printRoot(doc)
  doc.defaultView?.dispatchEvent(new Event(PRINT_PREPARE_EVENT))
  measureAndMark(root, box)
  return eagerLoadImages(root)
}

/**
 * The full preparation for a print the app starts itself (the board menu's
 * Print / Save as PDF): the sync part, then a bounded wait for deferred tiles
 * to mount and settle, for their images to decode, and for charts to
 * re-measure at the print column (they observe their container, which print
 * mode has just narrowed) — then the tables and tiles are measured again,
 * since only now are the heights final. Resolves in well under a second on a
 * warm board; never later than the two bounds above on a cold one. Pair with
 * `finishPrint` on `afterprint`.
 */
export async function preparePrint(doc: Document = document): Promise<void> {
  const first = preparePrintSync(doc)
  // Two frames: deferred tiles mount on the event; narrowed chart containers
  // get their ResizeObserver callback and re-render.
  await nextFrame(doc)
  await nextFrame(doc)
  const root = printRoot(doc)
  await awaitTilesSettled(root, PRINT_WAIT_TILES_MS)
  // Tiles that just mounted brought their own lazy images.
  const later = eagerLoadImages(root)
  await awaitImages([...first, ...later], PRINT_WAIT_IMAGES_MS)
  measureAndMark(root, pageBox(doc))
  await nextFrame(doc)
}

/** Undo what a print prepared: leave print mode, drop the per-table zooms and the keep-whole marks. */
export function finishPrint(doc: Document = document): void {
  exitPrintMode(doc)
  const root = printRoot(doc)
  root.querySelectorAll("[data-print-keep]").forEach((el) => el.removeAttribute("data-print-keep"))
  root.querySelectorAll<HTMLElement>("table").forEach((t) => t.style.removeProperty(PRINT_TABLE_ZOOM_VAR))
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function nextFrame(doc: Document): Promise<void> {
  const win = doc.defaultView
  return new Promise((resolve) => {
    if (win && typeof win.requestAnimationFrame === "function") win.requestAnimationFrame(() => resolve())
    else setTimeout(resolve, 16)
  })
}
