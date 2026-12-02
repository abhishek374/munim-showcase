/**
 * The board "⋯" menu (6-Sep; regrouped 16-Sep): status first (who owns it,
 * public or private), then "This board" (visibility, transfer, duplicate),
 * then "Export" (print). Asserted on the component — boards sit behind a
 * login this suite cannot pass.
 */
import { QueryClientProvider, QueryClient } from "@tanstack/react-query"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, it, vi } from "vitest"
import { BoardOwnership, type OwnershipBoard } from "./BoardOwnership"

afterEach(() => vi.unstubAllGlobals())

function renderMenu(board: OwnershipBoard | null) {
  const calls: { url: string; init?: RequestInit }[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), init })
      if (String(url).includes("/api/auth/users")) {
        return new Response(JSON.stringify([{ id: "u2", email: "teammate@x.test" }, { id: "u1", email: "owner@x.test" }]), { status: 200 })
      }
      return new Response(JSON.stringify({ slug: "b", title: "B", visibility: "private" }), { status: 200 })
    }),
  )
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  render(
    <QueryClientProvider client={qc}>
      <BoardOwnership compact board={board} />
    </QueryClientProvider>,
  )
  return calls
}

const owned: OwnershipBoard = { slug: "b", title: "B", ownerEmail: "owner@x.test", visibility: "public", canEdit: true, isOwner: true }

/** The menu's rows in document order — the grouping is the point of the test. */
function menuOrder(): string[] {
  const menu = screen.getByRole("menu")
  return Array.from(menu.querySelectorAll("[data-testid]"))
    .map((el) => el.getAttribute("data-testid") ?? "")
    .filter(Boolean)
}

describe("board ⋯ menu", () => {
  it("folds status, visibility, transfer, duplicate and print into one dropdown", async () => {
    const user = userEvent.setup()
    renderMenu(owned)
    // Nothing but the trigger in the header strip.
    expect(screen.queryByText("Duplicate to my boards")).toBeNull()
    expect(screen.queryByText("Print / Save as PDF")).toBeNull()

    await user.click(screen.getByTestId("board-menu"))
    expect(await screen.findByText("Owned by you")).toBeTruthy()
    expect(screen.getByText("Public — everyone signed in")).toBeTruthy()
    expect(screen.getByTestId("visibility-toggle").textContent).toContain("Make private")
    expect(screen.getByTestId("transfer-owner")).toBeTruthy()
    expect(screen.getByTestId("save-a-copy").textContent).toContain("Duplicate to my boards")
    expect(screen.getByTestId("board-print").textContent).toContain("Print / Save as PDF")
  })

  // Three groups, each a different kind of thing: what the board IS (status),
  // what you can do TO it inside Munim, and what you can take OUT of Munim.
  // "Duplicate" and "Print / Save as PDF" must never sit in one group — they
  // read as the same verb and are not.
  it("reads status first, then this-board actions, then export last", async () => {
    const user = userEvent.setup()
    renderMenu(owned)
    await user.click(screen.getByTestId("board-menu"))
    await screen.findByText("Owned by you")
    expect(menuOrder()).toEqual(["board-status", "visibility-toggle", "transfer-owner", "save-a-copy", "board-print"])
    expect(screen.getByText("This board")).toBeTruthy()
    expect(screen.getByText("Export")).toBeTruthy()
    // The old density radio pair is gone for good.
    expect(screen.queryByText("Grouped tables")).toBeNull()
    expect(screen.queryByTestId("density-open")).toBeNull()
  })

  it("Make private PATCHes visibility on the board", async () => {
    const user = userEvent.setup()
    const calls = renderMenu(owned)
    await user.click(screen.getByTestId("board-menu"))
    await user.click(screen.getByTestId("visibility-toggle"))
    await waitFor(() => {
      const patch = calls.find((c) => c.init?.method === "PATCH")
      expect(patch).toBeTruthy()
      expect(patch!.url).toContain("/api/boards/b")
      expect(String(patch!.init?.body)).toContain('"visibility":"private"')
    })
  })

  it("Duplicate to my boards POSTs the duplicate", async () => {
    const user = userEvent.setup()
    const calls = renderMenu(owned)
    await user.click(screen.getByTestId("board-menu"))
    await user.click(screen.getByTestId("save-a-copy"))
    await waitFor(() => {
      const post = calls.find((c) => c.init?.method === "POST")
      expect(post).toBeTruthy()
      expect(post!.url).toContain("/api/boards/b/duplicate")
    })
  })

  it("Transfer to… lists the other accounts, never the current owner", async () => {
    const user = userEvent.setup()
    const calls = renderMenu(owned)
    // The account list is not fetched until the menu is open.
    expect(calls.some((c) => c.url.includes("/api/auth/users"))).toBe(false)
    await user.click(screen.getByTestId("board-menu"))
    await user.click(screen.getByTestId("transfer-owner"))
    expect(await screen.findByText("teammate@x.test")).toBeTruthy()
    expect(screen.queryByText("owner@x.test")).toBeNull()
  })

  it("a viewer sees the View only chip and no visibility / transfer items", async () => {
    const user = userEvent.setup()
    renderMenu({ ...owned, canEdit: false, isOwner: false })
    expect(screen.getByTestId("view-only-chip")).toBeTruthy()
    await user.click(screen.getByTestId("board-menu"))
    expect(await screen.findByText("Owned by owner@x.test")).toBeTruthy()
    expect(screen.getByTestId("save-a-copy")).toBeTruthy()
    expect(screen.queryByTestId("visibility-toggle")).toBeNull()
    expect(screen.queryByTestId("transfer-owner")).toBeNull()
  })

  it("a private board is flagged outside the menu; system boards cannot go private", async () => {
    const user = userEvent.setup()
    renderMenu({ ...owned, visibility: "private", isSystem: true })
    expect(screen.getByTestId("private-chip")).toBeTruthy()
    await user.click(screen.getByTestId("board-menu"))
    expect(await screen.findByText("Private — only you and admins")).toBeTruthy()
    expect(screen.queryByTestId("visibility-toggle")).toBeNull()
  })

  // Before the boards list has loaded there is no record to act on, so the
  // menu carries only what needs none: Export. (It used to carry the density
  // radio pair in this state; that control is gone.)
  it("with no board record yet the menu carries only Export", async () => {
    const user = userEvent.setup()
    renderMenu(null)
    await user.click(screen.getByTestId("board-menu"))
    expect(await screen.findByTestId("board-print")).toBeTruthy()
    expect(menuOrder()).toEqual(["board-print"])
    expect(screen.queryByText(/Owned by/)).toBeNull()
    expect(screen.queryByText("This board")).toBeNull()
    expect(screen.queryByTestId("save-a-copy")).toBeNull()
  })

  // Print / Save as PDF (16-Sep-2026): the menu item needs no board record
  // to be ready. It runs the print preparation (lib/print-prepare.ts —
  // deferred tiles, lazy images, chart re-measure) and THEN calls
  // window.print(); the @media print CSS in index.css does the rest.
  it("Print / Save as PDF prepares the page, then calls window.print(), with or without a board record", async () => {
    const user = userEvent.setup()
    const printSpy = vi.fn(() => {
      // By the time the dialog opens the document must be in print mode —
      // the narrowed column charts re-measured at, the fitted tables.
      expect(document.documentElement.hasAttribute("data-printing")).toBe(true)
    })
    vi.stubGlobal("print", printSpy)
    renderMenu(null)
    await user.click(screen.getByTestId("board-menu"))
    const printItem = await screen.findByTestId("board-print")
    expect(printItem.textContent).toContain("Print / Save as PDF")
    await user.click(printItem)
    await waitFor(() => expect(printSpy).toHaveBeenCalledTimes(1))
    window.dispatchEvent(new Event("afterprint"))
    expect(document.documentElement.hasAttribute("data-printing")).toBe(false)
  })

  // Chrome's own "Save as PDF" destination proposes document.title as the
  // filename, and every route carries the app-wide "Munim" — the item swaps
  // the board's name in for the print (verified 16-Sep-2026: the file landed
  // as "Sales Deep Dive — Munim — 2026-09-16.pdf"), and afterprint puts the
  // real title back. Windows' "Microsoft Print to PDF" printer names the file
  // itself and ignores the job title; that is the driver, not the page.
  it("Print / Save as PDF names the file after the board, then restores the title", async () => {
    const user = userEvent.setup()
    const printSpy = vi.fn()
    vi.stubGlobal("print", printSpy)
    document.title = "Munim"
    renderMenu(owned)
    await user.click(screen.getByTestId("board-menu"))
    await user.click(await screen.findByTestId("board-print"))
    // The title is swapped before the (async) preparation, so a slow prepare
    // never races the dialog.
    expect(document.title).toContain("B")
    expect(document.title).not.toBe("Munim")
    await waitFor(() => expect(printSpy).toHaveBeenCalledTimes(1))
    window.dispatchEvent(new Event("afterprint"))
    expect(document.title).toBe("Munim")
  })
})
