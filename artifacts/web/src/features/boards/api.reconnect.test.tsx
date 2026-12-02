import * as React from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { useBoard, useBoards } from "./api"

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

function wrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
}

function BoardListProbe() {
  const query = useBoards()
  return <div>{query.data?.boards[0]?.title ?? (query.isError ? "list failed" : "loading")}</div>
}

function BoardDetailProbe() {
  const query = useBoard("network-pulse")
  return (
    <div>
      <span>{query.data?.title ?? (query.isError ? "detail failed" : "loading")}</span>
      {query.isFetching && <span>refreshing</span>}
    </div>
  )
}

function client(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
    },
  })
}

describe("board read recovery", () => {
  it("retries a short board-list reconnect window", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ error: "temporarily unavailable" }, 503))
      .mockResolvedValueOnce(json({ error: "temporarily unavailable" }, 503))
      .mockResolvedValue(
        json({ boards: [{ title: "Network Pulse" }], pinnedCount: 0, totalCount: 1 }),
      )
    vi.stubGlobal("fetch", fetchMock)

    render(<BoardListProbe />, { wrapper: wrapper(client()) })

    expect(await screen.findByText("Network Pulse", {}, { timeout: 4_000 })).toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it("keeps the last-good board visible while a focused tab reconnects", async () => {
    let releaseReconnect!: () => void
    const reconnect = new Promise<Response>((resolve) => {
      releaseReconnect = () =>
        resolve(
          json({
            id: "board-1",
            slug: "network-pulse",
            title: "Network Pulse recovered",
            cards: [],
          }),
        )
    })
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        json({
          id: "board-1",
          slug: "network-pulse",
          title: "Network Pulse cached",
          cards: [],
        }),
      )
      .mockReturnValueOnce(reconnect)
    vi.stubGlobal("fetch", fetchMock)

    const queryClient = client()
    queryClient.setDefaultOptions({
      queries: { retry: false, gcTime: 5 * 60_000 },
    })
    const firstVisit = render(<BoardDetailProbe />, { wrapper: wrapper(queryClient) })
    expect(await screen.findByText("Network Pulse cached")).toBeInTheDocument()

    firstVisit.unmount()
    render(<BoardDetailProbe />, { wrapper: wrapper(queryClient) })

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    expect(screen.getByText("Network Pulse cached")).toBeInTheDocument()
    expect(screen.getByText("refreshing")).toBeInTheDocument()

    releaseReconnect()
    expect(await screen.findByText("Network Pulse recovered")).toBeInTheDocument()
  })
})