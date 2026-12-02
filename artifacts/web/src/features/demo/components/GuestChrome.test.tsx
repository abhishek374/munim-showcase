/**
 * The visitor demo's chrome in the full app: the "Demo · sample data" banner and the WhatsApp
 * "coming soon" screens appear for a guest session only, and the Ask limit panel offers the saved
 * questions and the check-up form.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

const auth = vi.hoisted(() => ({ user: null as unknown }))
vi.mock("@/features/auth", () => ({ useAuth: () => ({ user: auth.user }) }))
// The public demo's saved-answers agent (its own fixtures and fetches); here only its presence matters.
vi.mock("./DemoAgent", () => ({ DemoAgent: () => <div>the saved sample answers</div> }))

const { DemoAskLimit, DemoGuestBanner, guestAskPaused, guestComingSoon } = await import("./GuestChrome")
const { AskError } = await import("@/features/ask/api")
const { DemoAskRefusalError } = await import("@/features/ask/api")

const GUEST = {
  id: "g",
  email: "Demo visitor",
  isAdmin: false,
  guest: { expiresAt: "2026-10-06T00:00:00Z", askEnabled: true, questionsPerDay: 5, questionsLeft: 3, contactUrl: "https://site.example/?utm_source=demo#request" },
}

function wrap(ui: React.ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>)
}

afterEach(() => {
  auth.user = null
  vi.unstubAllGlobals()
})

describe("visitor demo chrome", () => {
  it("a guest sees the banner with the questions left and the way to their own board", () => {
    auth.user = GUEST
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(GUEST), { headers: { "content-type": "application/json" } })))
    wrap(<DemoGuestBanner />)
    expect(screen.getByText("Demo · sample data")).toBeTruthy()
    expect(screen.getByText(/3 of 5 live questions left today/)).toBeTruthy()
    const own = screen.getByRole("link", { name: /Get your own store's board/ })
    expect(own.getAttribute("href")).toBe("https://site.example/?utm_source=demo#request")
    expect(own.getAttribute("target")).toBeNull()
  })

  it("a real user sees no banner", () => {
    auth.user = { id: "u", email: "a@b.co", isAdmin: false }
    const { container } = wrap(<DemoGuestBanner />)
    expect(container.textContent).toBe("")
  })

  it("WhatsApp screens are 'coming soon' for a guest and unchanged for a real user", () => {
    const Page = () => <div>the channels screen</div>
    const Gated = guestComingSoon(Page, "WhatsApp channels")
    auth.user = GUEST
    const a = wrap(<Gated />)
    expect(a.container.textContent).toContain("Coming soon in the demo")
    expect(a.container.textContent).not.toContain("the channels screen")
    a.unmount()
    auth.user = { id: "u", email: "a@b.co", isAdmin: false }
    expect(wrap(<Gated />).container.textContent).toContain("the channels screen")
  })

  it("live Ask off (DEMO_ASK=off): no live-question count, and Ask shows the saved answers and the form, not an error", async () => {
    const OFF = { ...GUEST, guest: { ...GUEST.guest, askEnabled: false, questionsLeft: 0 } }
    auth.user = OFF
    const banner = wrap(<DemoGuestBanner />)
    expect(banner.container.textContent).toContain("saved answers only")
    expect(banner.container.textContent).not.toMatch(/live questions left/)
    banner.unmount()

    const LiveAsk = () => <div>the live Ask page</div>
    const Gated = guestAskPaused(LiveAsk)
    const a = wrap(<Gated />)
    expect(await screen.findByText("the saved sample answers")).toBeTruthy()
    expect(a.container.textContent).toContain("Live questions are off in the demo today")
    expect(a.container.textContent).not.toContain("the live Ask page")
    expect(a.container.textContent).not.toMatch(/couldn't|error|failed/i)
    const door = screen.getByRole("link", { name: /Ask Abhishek for your own store/ })
    expect(door.getAttribute("href")).toBe("https://site.example/?utm_source=demo#request")
    expect(door.getAttribute("target")).toBeNull()
    a.unmount()

    // Live Ask on, and every real user: the real Ask page.
    auth.user = GUEST
    expect(wrap(<Gated />).container.textContent).toContain("the live Ask page")
    auth.user = { id: "u", email: "a@b.co", isAdmin: false }
    expect(wrap(<Gated />).container.textContent).toContain("the live Ask page")
  })

  it("the Ask limit panel lists the saved questions and the check-up form, same tab", () => {
    wrap(
      <DemoAskLimit
        message="Today's demo questions are used up."
        sampleQuestions={[{ id: "q1", question: "How did sales go yesterday?" }]}
        contactUrl="https://site.example/?utm_source=demo#request"
      />,
    )
    expect(screen.getByText("Today's demo questions are used up.")).toBeTruthy()
    expect(screen.getByRole("link", { name: "How did sales go yesterday?" }).getAttribute("href")).toMatch(/\/demo\/agent$/)
    const door = screen.getByRole("link", { name: /Ask Abhishek for your own store/ })
    expect(door.getAttribute("href")).toBe("https://site.example/?utm_source=demo#request")
    expect(door.getAttribute("target")).toBeNull()
  })

  it("a demo refusal is an AskError that is not retryable", () => {
    const e = new DemoAskRefusalError({ error: "Today's demo questions are used up.", code: "demo_ask_limit", sampleQuestions: [], contactUrl: "https://site.example/#request" })
    expect(e).toBeInstanceOf(AskError)
    expect(e.retryable).toBe(false)
    expect(e.code).toBe("demo_ask_limit")
  })
})
