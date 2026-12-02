/**
 * Layout pins for the created view (30-Aug — the digest-refresh placement was
 * reported missing three times while the code was right and the environment
 * stale; these assertions make the layout a tested fact, not an assurance).
 *
 * Pinned:
 *  1. DIGEST REFRESH renders INSIDE the delivery panel, ABOVE "Also send to
 *     WhatsApp" (approved Option A order) — and the created view has no
 *     stray page-bottom "Refresh" label.
 *  2. The back controls are two stacked rows ("Previous page", then a
 *     "Pulse Config" link) — the same-batch change, so this test failing/
 *     passing together with (1) also fingerprints a stale build.
 */
import { render, screen } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { describe, it, expect, vi } from "vitest"

const PULSE = vi.hoisted(() => ({
  id: "p1",
  name: "Sales · Live",
  sourceKind: "builtin",
  sourceRef: "registry:sales-live",
  sourceLabel: "Built in",
  originThreadId: null,
  cadence: "hourly",
  sendTime: "07:30",
  days: "*",
  refreshMode: "live",
  waLayout: "digest",
  timezone: "Asia/Kolkata",
  enabled: false,
  lastSentAt: null,
  createdBy: "system",
  cards: [
    {
      id: "c1",
      kind: "answer",
      title: "Category Sales Ranking",
      reportType: null,
      subscriptionId: null,
      cardSpec: {
        kind: "answer",
        question: "How did categories rank?",
        answer: { answer: "Candles led.", tableData: [{ Category: "Candles", Sales: 100 }] },
      },
    },
  ],
  recipients: [],
  schedulable: false,
  blockers: [],
  deliveryEditable: true,
  liveAvailable: false,
  liveRequestStatus: null,
}))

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

function renderCreatedView() {
  window.history.replaceState(null, "", "/pulse/new?open=p1")
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <PulseCreateStep />
    </QueryClientProvider>,
  )
}

describe("PulseCreateStep · created view layout", () => {
  it("Digest refresh sits inside the delivery panel, above the WhatsApp section", () => {
    renderCreatedView()
    const refresh = screen.getByText("Digest refresh")
    const wa = screen.getByText("Also send to WhatsApp")
    // Same panel: both under the created-banner's bordered container.
    expect(refresh.closest("div.rounded-\\[12px\\]")).not.toBeNull()
    // Order: refresh BEFORE the WhatsApp toggle in document order.
    expect(refresh.compareDocumentPosition(wa) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // The pills live with the label.
    expect(screen.getByText("Daily")).toBeInTheDocument()
    expect(screen.getByText("Off")).toBeInTheDocument()
    // No orphaned page-bottom "Refresh" label in the created view.
    expect(screen.queryByText("Refresh")).toBeNull()
  })

  it("back controls are two stacked rows — Previous page, then a Pulse Config link", () => {
    renderCreatedView()
    expect(screen.getByText("Previous page")).toBeInTheDocument()
    expect(screen.getByText("Pulse Config")).toBeInTheDocument()
    expect(screen.queryByText("Back to Pulse Config")).toBeNull()
  })
})
