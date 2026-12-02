import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, it, expect, afterEach, vi } from "vitest"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { PulseMenu } from "./PulseMenu"

/** Menu actions mount an unsubscribe mutation, so every render needs a
 *  query client — same as the digest page that actually hosts this menu. */
function draw(props: { pulseId: string; pulseName: string; boardSlug: string | null }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <PulseMenu {...props} />
    </QueryClientProvider>,
  )
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("PulseMenu", () => {
  it("stays shut until asked", () => {
    draw({ pulseId: "p1", pulseName: "Sales · Live", boardSlug: "sales-hourly" })
    expect(screen.queryByText("Edit this pulse")).not.toBeInTheDocument()
  })

  /**
   * The point of the control: the digest is where someone notices a pulse is
   * wrong, and the fix lives in the editor. It routes to the register's OWN
   * editor rather than a digest-specific one, so a pulse's rules have a single
   * home.
   */
  it("routes to the pulse editor the register uses", async () => {
    const user = userEvent.setup()
    draw({ pulseId: "p1", pulseName: "Sales · Live", boardSlug: "sales-hourly" })

    await user.click(screen.getByLabelText("Actions for Sales · Live"))
    await user.click(screen.getByText("Edit this pulse"))

    expect(window.location.pathname + window.location.search).toBe("/pulse/new?open=p1")
  })

  it("offers the board only when the pulse records one", async () => {
    const user = userEvent.setup()
    const { unmount } = draw({ pulseId: "p1", pulseName: "With board", boardSlug: "sales-hourly" })
    await user.click(screen.getByLabelText("Actions for With board"))
    expect(screen.getByText("Open the board")).toBeInTheDocument()
    unmount()

    draw({ pulseId: "p2", pulseName: "No board", boardSlug: null })
    await user.click(screen.getByLabelText("Actions for No board"))
    // Editing is still offered — only the dead route is withheld.
    expect(screen.getByText("Edit this pulse")).toBeInTheDocument()
    expect(screen.queryByText("Open the board")).not.toBeInTheDocument()
  })

  /**
   * The snooze control: it unsubscribes THIS user from the pulse's digest
   * feed without touching the pulse itself — the delete-or-nothing choice
   * the register forces is not the only way out from here.
   */
  it("removes the pulse from the digest without deleting it", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    )
    const user = userEvent.setup()
    draw({ pulseId: "p1", pulseName: "Sales · Live", boardSlug: "sales-hourly" })

    await user.click(screen.getByLabelText("Actions for Sales · Live"))
    await user.click(screen.getByText("Remove from digest"))

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/api/pulses/p1/subscribe"),
        expect.objectContaining({ method: "DELETE" }),
      )
    })
  })
})

describe("digest grid", () => {
  /**
   * auto-FILL, never auto-FIT.
   *
   * They differ in exactly one case, which is the case that matters here: with
   * a single card, auto-fit collapses the empty track and stretches that card
   * across the full width, while auto-fill keeps the track so a one-card pulse
   * leaves the other half of the row empty. A one-word edit reverts it and
   * nothing else in the page would look wrong, so it is worth pinning.
   */
  it("keeps the empty column for a one-card pulse", () => {
    const src = readFileSync(resolve(__dirname, "../pages/Digest.tsx"), "utf8")
    // min(…, 100%): the column never exceeds a phone screen (20-Nov-2026).
    expect(src).toContain("repeat(auto-fill, minmax(min(460px, 100%), 1fr))")
    expect(src, "auto-fit would stretch a lone card full width").not.toContain("auto-fit")
  })
})
