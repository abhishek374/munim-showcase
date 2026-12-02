/**
 * The super admin's "acting in" switcher (two-tier admin): shown only to a
 * super admin, lists the brands the server returns, and switching posts the
 * choice (the server logs it) before the page reloads as the new brand.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }))
const auth = vi.hoisted(() => ({ user: { id: "u1", email: "admin@munim.app", isAdmin: true, isSuperAdmin: true } as Record<string, unknown> }))
vi.mock("../context/AuthContext", () => ({ useAuth: () => ({ user: auth.user }) }))

import { BrandSwitcher } from "./BrandSwitcher"

const calls: { url: string; method: string; body: unknown }[] = []
const brands = { own: null as string | null }
const reload = vi.fn()
beforeEach(() => {
  calls.length = 0
  brands.own = null
  reload.mockReset()
  Object.defineProperty(window, "location", { value: { ...window.location, reload }, writable: true })
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET"
      calls.push({ url: String(input), method, body: init?.body ? JSON.parse(String(init.body)) : undefined })
      const body =
        method === "POST"
          ? { actingBrandId: "t_pilot" }
          : { brands: [{ id: "demo", name: "Demo" }, { id: "t_pilot", name: "PilotStore" }], actingBrandId: null, ownBrandId: brands.own }
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } })
    }),
  )
})
afterEach(() => vi.unstubAllGlobals())

function renderSwitcher() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <BrandSwitcher />
    </QueryClientProvider>,
  )
}

describe("BrandSwitcher", () => {
  it("a super admin sees every brand and switching posts the choice, then reloads", async () => {
    auth.user = { id: "u1", email: "admin@munim.app", isAdmin: true, isSuperAdmin: true }
    renderSwitcher()
    const select = (await screen.findByRole("combobox", { name: "Act in brand" })) as HTMLSelectElement
    expect([...select.options].map((o) => o.textContent)).toEqual(["Your own brand", "Demo", "PilotStore"])
    fireEvent.change(select, { target: { value: "t_pilot" } })
    await waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true))
    const post = calls.find((c) => c.method === "POST")!
    expect(post.url).toContain("/auth/acting-brand")
    expect(post.body).toEqual({ brandId: "t_pilot" })
    await waitFor(() => expect(reload).toHaveBeenCalled())
  })

  it("names the account's own brand on 'Your own' and does not list it twice", async () => {
    auth.user = { id: "u1", email: "admin@munim.app", isAdmin: true, isSuperAdmin: true }
    brands.own = "t_pilot"
    renderSwitcher()
    const select = (await screen.findByRole("combobox", { name: "Act in brand" })) as HTMLSelectElement
    await waitFor(() => expect([...select.options].map((o) => o.textContent)).toEqual(["Your own (PilotStore)", "Demo"]))
    expect(select.value).toBe("__own__")
    fireEvent.change(select, { target: { value: "demo" } })
    await waitFor(() => expect(calls.find((c) => c.method === "POST")?.body).toEqual({ brandId: "demo" }))
  })

  it("a brand admin or an ordinary user sees nothing and asks for nothing", async () => {
    auth.user = { id: "u2", email: "owner@pilotstore.in", isAdmin: true, isSuperAdmin: false }
    const { container } = renderSwitcher()
    await new Promise((r) => setTimeout(r, 20))
    expect(container.innerHTML).toBe("")
    expect(calls).toHaveLength(0)
  })
})
