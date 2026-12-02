/**
 * Row 249 (2-Sep): a new pulse from Pulse Config is a SERVER draft from the
 * first click — POST /api/pulses with status "draft" and no cards — and the
 * page lands on /pulse/new?open=<id>, the server-backed create step where the
 * Studio dock mounts with full context. No sessionStorage draft is written.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"

const spies = vi.hoisted(() => ({
  create: vi.fn(),
}))

vi.mock("../pulses-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../pulses-api")>()
  const mutation = () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false })
  return {
    ...actual,
    usePulses: () => ({ data: [], isLoading: false, isError: false }),
    useDeletePulse: mutation,
    useCreatePulseWithCards: () => ({
      mutate: spies.create,
      mutateAsync: vi.fn(),
      isPending: false,
    }),
  }
})

vi.mock("@/features/digest/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/digest/api")>()
  const mutation = () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false })
  return {
    ...actual,
    usePulseCatalogue: () => ({ data: undefined }),
    useSubscribePulse: mutation,
    useUnsubscribePulse: mutation,
  }
})

vi.mock("@/context/AuthContext", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/context/AuthContext")>()
  return { ...actual, useAuth: () => ({ user: { email: "founder@example.com", role: "owner" } }) }
})

import Pulse from "./Pulse"

beforeEach(() => {
  sessionStorage.clear()
  spies.create.mockReset()
  window.history.replaceState(null, "", "/pulse")
})

describe("Pulse Config · New pulse", () => {
  it("creates a server draft (status draft, no cards) and opens it as ?open=<id>", async () => {
    spies.create.mockImplementation((_input: unknown, opts?: { onSuccess?: (p: unknown) => void }) => {
      opts?.onSuccess?.({ id: "p-new" })
    })
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={qc}>
        <Pulse />
      </QueryClientProvider>,
    )
    fireEvent.click(screen.getByRole("button", { name: /new pulse/i }))
    await waitFor(() => expect(spies.create).toHaveBeenCalledTimes(1))
    const input = spies.create.mock.calls[0]![0] as Record<string, unknown>
    expect(input).toMatchObject({ name: "New pulse", status: "draft", sourceLabel: "Pulse Config", cards: [] })
    await waitFor(() => expect(window.location.search).toBe("?open=p-new"))
    expect(window.location.pathname).toBe("/pulse/new")
    // Nothing browser-local any more.
    expect(Object.keys(sessionStorage).filter((k) => k.startsWith("munim:pulse-draft:"))).toHaveLength(0)
  })
})
