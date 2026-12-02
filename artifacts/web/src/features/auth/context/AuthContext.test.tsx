/**
 * One sign-out (d2c docs/features/munim.md "One sign-out"): a sign-out the person chose sends
 * the browser to d2c's sign-out (so d2c cannot sign them straight back in) and clears the
 * "sign in again" record; a session that merely expired does neither: it keeps the record,
 * with the email masked, for the /login "Continue as …" button.
 */
import { act, render, renderHook, screen, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { getGetBrandQueryKey } from "@workspace/api-client-react"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const leaveTo = vi.hoisted(() => vi.fn())
vi.mock("@/features/auth/session-expiry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/auth/session-expiry")>()
  return { ...actual, leaveTo }
})

import {
  SESSION_EXPIRED_EVENT,
  _resetSessionExpiryWatchForTests,
  readSignInAgain,
  rememberSignInAgain,
} from "@/features/auth/session-expiry"
import { AuthProvider, useAuth } from "./AuthContext"
import Login from "../pages/Login"

const D2C = "https://munim-d2c-web-prod.fly.dev"
const USER = { id: "u1", email: "founder@example.com", isAdmin: false }

function setup(brand: { brand: unknown; controlPlaneUrl?: string | null }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  qc.setQueryData(getGetBrandQueryKey(), brand)
  const calls: string[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      calls.push(url)
      if (url.endsWith("/api/auth/me")) return new Response(JSON.stringify(USER), { status: 200 })
      if (url.endsWith("/api/auth/logout")) return new Response(null, { status: 204 })
      return new Response("{}", { status: 200 })
    }),
  )
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <AuthProvider>{children}</AuthProvider>
    </QueryClientProvider>
  )
  return { wrapper, calls }
}

beforeEach(() => {
  _resetSessionExpiryWatchForTests()
  leaveTo.mockReset()
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe("deliberate sign-out", () => {
  it("ends the board session, clears the record, then sends the browser to d2c's sign-out", async () => {
    const { wrapper, calls } = setup({ brand: { id: "web" }, controlPlaneUrl: D2C })
    rememberSignInAgain({ controlPlaneUrl: D2C, maskedEmail: "abhi…@gmail.com" })
    const { result } = renderHook(() => useAuth(), { wrapper })
    await waitFor(() => expect(result.current.user?.email).toBe(USER.email))

    await act(() => result.current.logout())

    expect(calls.some((u) => u.endsWith("/api/auth/logout"))).toBe(true)
    expect(result.current.user).toBeNull()
    expect(readSignInAgain()).toBeNull()
    const back = `${window.location.origin}/login`
    expect(leaveTo).toHaveBeenCalledTimes(1)
    expect(leaveTo).toHaveBeenCalledWith(`${D2C}/api/auth/signout?return=${encodeURIComponent(back)}`)
  })

  it("stays on the board for a user with no control plane (legacy, demo)", async () => {
    const { wrapper } = setup({ brand: null })
    const { result } = renderHook(() => useAuth(), { wrapper })
    await waitFor(() => expect(result.current.user).not.toBeNull())
    await act(() => result.current.logout())
    expect(leaveTo).not.toHaveBeenCalled()
    expect(readSignInAgain()).toBeNull()
  })
})

describe("session expiry", () => {
  it("does not sign out of d2c; keeps the record with only the masked email", async () => {
    const { wrapper } = setup({ brand: { id: "web" }, controlPlaneUrl: D2C })
    const { result } = renderHook(() => useAuth(), { wrapper })
    await waitFor(() => expect(result.current.user).not.toBeNull())

    act(() => {
      window.dispatchEvent(new CustomEvent(SESSION_EXPIRED_EVENT, { detail: { url: "/api/v3/x" } }))
    })

    expect(result.current.user).toBeNull()
    expect(leaveTo).not.toHaveBeenCalled()
    expect(readSignInAgain()).toEqual({ controlPlaneUrl: D2C, maskedEmail: "abhi…@gmail.com" })
    expect(window.sessionStorage.getItem("munim.signInAgain")).not.toContain(USER.email)
  })
})

describe("/login after expiry", () => {
  it("labels the button with the masked email and links to d2c", async () => {
    const { wrapper } = setup({ brand: null })
    rememberSignInAgain({ controlPlaneUrl: D2C, maskedEmail: "abhi…@gmail.com" })
    render(<Login />, { wrapper })
    const link = await screen.findByRole("link", { name: "Continue as abhi…@gmail.com" })
    expect(link).toHaveAttribute("href", `${D2C}/app`)
  })

  it("shows no button after a deliberate sign-out (no record)", async () => {
    const { wrapper } = setup({ brand: null })
    render(<Login />, { wrapper })
    await screen.findByRole("button", { name: "Sign in" })
    expect(screen.queryByRole("link", { name: /Continue as|Open your board/ })).toBeNull()
    expect(screen.queryByText(/You were signed out/)).toBeNull()
  })
})
