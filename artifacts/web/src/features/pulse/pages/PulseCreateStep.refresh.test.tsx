/**
 * "Refresh now" on Pulse Config (3-Sep).
 *
 * A card whose model endpoint failed must be recoverable from the page
 * itself — no hard reload. Pinned end to end with the REAL hooks and a
 * scripted fetch: the card first fails (502, snapshot missing), the header's
 * Refresh now POSTs /api/pulses/:id/refresh, the hook invalidates the card
 * models, the card refetches and renders, and the stamp shows the time the
 * server reported.
 */
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { describe, it, expect, vi, afterEach } from "vitest"

const PULSE = vi.hoisted(() => ({
  id: "p1",
  name: "Sales · Live",
  sourceKind: "builtin",
  sourceRef: "registry:sales-live",
  sourceLabel: "Built in",
  originThreadId: null,
  status: "active",
  cadence: "hourly",
  sendTime: "07:30",
  days: "*",
  refreshMode: "daily",
  waLayout: "digest",
  timezone: "Asia/Kolkata",
  enabled: false,
  lastSentAt: null,
  createdBy: "system",
  cards: [
    {
      id: "c1",
      kind: "registry",
      title: "Live · Network now",
      reportType: null,
      subscriptionId: null,
      cardSpec: { registryCardId: "ov", renderer: "brief:overall", source: [{ endpoint: "/v3/x" }] },
    },
  ],
  recipients: [],
  schedulable: false,
  blockers: [],
  deliveryEditable: true,
  liveAvailable: false,
  liveRequestStatus: null,
}))

// Everything except useRefreshPulse is stubbed — that one stays real so the
// test covers the endpoint call AND the invalidation that refetches the card.
vi.mock("../pulses-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../pulses-api")>()
  const mutation = () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false })
  return {
    ...actual,
    usePulses: () => ({ data: [PULSE], isLoading: false }),
    useCardTypes: () => ({ data: [] }),
    useChannels: () => ({ data: [] }),
    useLiveAvailable: () => ({ data: { liveAvailable: false } }),
    useWorkspaceUsers: () => ({ data: [] }),
    useAddPulseCard: mutation,
    useSetCardSections: mutation,
    useReorderCards: mutation,
    useRenameCard: mutation,
    useCreatePulseWithCards: mutation,
    useDeletePulse: mutation,
    useRemovePulseCard: mutation,
    useRequestLive: mutation,
    useSetRecipients: mutation,
    useSetWaState: mutation,
    useTestSendPulse: mutation,
    useTransferPulse: mutation,
    useUpdatePulse: mutation,
    useWaAdapt: mutation,
    useWaRedraw: mutation,
  }
})

vi.mock("@/features/auth/context/AuthContext", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/auth/context/AuthContext")>()
  return { ...actual, useAuth: () => ({ user: { email: "founder@example.com" } }) }
})

import PulseCreateStep from "./PulseCreateStep"

const BRIEF = {
  latest: "2026-09-03",
  prevDay: "2026-09-02",
  monthElapsedPct: 10,
  channels: [
    { label: "Overall", sales: 1_000_000, vsForecast: null, last7Avg: null, vsSameWeekdays: null, mtd: 1, target: 1, targetAchievedPct: null },
  ],
  rows: [],
}

const MODEL_OK = {
  pulse: "Sales · Live",
  cardId: "c1",
  registryCardId: "ov",
  title: "Live · Network now",
  renderer: "brief:overall",
  sourceTileKey: null,
  sources: [],
  model: BRIEF,
}

function reply(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response
}

/** The card's model fails until the refresh has been asked for; then it
 *  builds. Mirrors the real sequence: 502 → Refresh now → rebuilt → 200. */
function scriptFetch() {
  let refreshed = false
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (/\/api\/pulses\/p1\/refresh$/.test(url) && init?.method === "POST") {
      refreshed = true
      return reply(200, { ok: true, pending: false, refreshed: true, refreshedAt: "2026-09-03T06:12:00.000Z" })
    }
    if (/\/api\/pulses\/p1\/cards\/c1\/model$/.test(url)) {
      return refreshed
        ? reply(200, MODEL_OK)
        : reply(502, { error: "Object not found: /test/materializations/2f76/2026-09-03/abc.json", renderer: "brief:overall" })
    }
    return reply(404, { error: `unexpected ${url}` })
  })
  vi.stubGlobal("fetch", fn)
  return fn
}

function renderCreatedView() {
  window.history.replaceState(null, "", "/pulse/new?open=p1")
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <PulseCreateStep />
    </QueryClientProvider>,
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("PulseCreateStep · Refresh now", () => {
  it("POSTs the pulse refresh, refetches the failed card, and stamps the server's time", async () => {
    const fetchFn = scriptFetch()
    renderCreatedView()

    // The honest failure, not "No data captured".
    expect(await screen.findByText("Couldn't load this card's numbers")).toBeInTheDocument()
    expect(screen.getByText("snapshot not published for the current data version")).toBeInTheDocument()
    expect(screen.getByText("refreshed before 06:00")).toBeInTheDocument()

    await userEvent.click(screen.getByRole("button", { name: /Refresh now/ }))

    await waitFor(() =>
      expect(
        fetchFn.mock.calls.some(([u, i]) => /\/api\/pulses\/p1\/refresh$/.test(String(u)) && i?.method === "POST"),
      ).toBe(true),
    )
    // The card model was refetched (not merely the page re-rendered) and now
    // draws — without any reload.
    expect(await screen.findByText("Overall")).toBeInTheDocument()
    const modelCalls = fetchFn.mock.calls.filter(([u]) => /\/cards\/c1\/model$/.test(String(u)))
    expect(modelCalls.length).toBeGreaterThanOrEqual(2)
    expect(screen.queryByText("Couldn't load this card's numbers")).toBeNull()
    // 06:12Z is 11:42 IST — the stamp is the server's run time, in the
    // digest's own clock.
    expect(await screen.findByText("refreshed 11:42")).toBeInTheDocument()
  })
})
