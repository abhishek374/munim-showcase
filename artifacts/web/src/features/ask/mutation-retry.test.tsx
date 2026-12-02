/**
 * React Query mutation settlement regression coverage.
 *
 * Keep these tests on the installed @tanstack/react-query version. A truthy
 * mutation retry setting currently leaves mutateAsync pending after its first
 * failed request, so the application uses explicit fail-fast mutations and
 * user-driven retries instead.
 */
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import * as React from "react";
import { useResumeThread, useStartThread } from "./api";

const THREAD_ID = "22222222-2222-4222-8222-222222222222";

function wrapper({ children }: { children: React.ReactNode }) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function unavailableResponse() {
  return new Response(
    JSON.stringify({
      error: "Service temporarily unavailable",
      retryable: true,
    }),
    {
      status: 503,
      headers: { "Content-Type": "application/json" },
    },
  );
}

describe("mutation retry settlement", () => {
  it("rejects a failed resume instead of leaving mutateAsync pending", async () => {
    const fetchMock = vi.fn().mockResolvedValue(unavailableResponse());
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useResumeThread(), { wrapper });

    const settled = result.current.mutateAsync(THREAD_ID).then(
      () => "resolved",
      () => "rejected",
    );

    await expect(settled).resolves.toBe("rejected");
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("settles after the start action's one explicit replay also fails", async () => {
    const fetchMock = vi.fn().mockResolvedValue(unavailableResponse());
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useStartThread(), { wrapper });

    const settled = result.current.mutateAsync(null).then(
      () => "resolved",
      () => "rejected",
    );

    await expect(settled).resolves.toBe("rejected");
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
