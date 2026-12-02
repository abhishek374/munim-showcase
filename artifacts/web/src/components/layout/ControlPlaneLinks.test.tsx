/**
 * The sidebar's way back to the d2c control plane: the last Config items,
 * Business profile and Sources, shown to a brand user; never to legacy or
 * the demo (GET /api/brand answers `{ brand: null }` for them).
 */
import { describe, expect, it, vi } from "vitest"
import { render, screen } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { getGetBrandQueryKey } from "@workspace/api-client-react"

vi.mock("@/context/AuthContext", () => ({ useAuth: () => ({ user: null, logout: vi.fn() }) }))

import { ControlPlaneLinks } from "./Sidebar"

const BRAND = {
  brandId: "t_pilot",
  displayName: "PilotStore",
  shortName: "PilotStore",
  description: null,
  logoUrl: null,
  storeCount: 1,
  source: "shopify",
}

function renderWith(body: unknown) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  qc.setQueryData(getGetBrandQueryKey(), body)
  return render(
    <QueryClientProvider client={qc}>
      <ControlPlaneLinks />
    </QueryClientProvider>,
  )
}

describe("ControlPlaneLinks", () => {
  it("lists Business profile, Sources, WhatsApp and Settings as external Config items", () => {
    renderWith({ brand: BRAND, controlPlaneUrl: "https://munim-d2c-web-prod.fly.dev" })
    const profile = screen.getByRole("link", { name: "Business profile" })
    expect(profile).toHaveAttribute("href", "https://munim-d2c-web-prod.fly.dev/app/profile")
    expect(profile).toHaveAttribute("target", "_blank")
    const sources = screen.getByRole("link", { name: "Sources" })
    expect(sources).toHaveAttribute("href", "https://munim-d2c-web-prod.fly.dev/app/connectors")
    expect(sources).toHaveAttribute("target", "_blank")
    expect(screen.getByRole("link", { name: "WhatsApp" })).toHaveAttribute("href", "https://munim-d2c-web-prod.fly.dev/app/whatsapp")
    expect(screen.getByRole("link", { name: "Settings" })).toHaveAttribute("href", "https://munim-d2c-web-prod.fly.dev/app/settings")
    expect(screen.getAllByRole("link")).toHaveLength(4)
  })

  it("shows nothing for legacy or the demo (no brand)", () => {
    renderWith({ brand: null })
    expect(screen.queryByTestId("control-plane-links")).toBeNull()
  })

  it("shows nothing when the deployment names no control plane", () => {
    renderWith({ brand: BRAND, controlPlaneUrl: null })
    expect(screen.queryByTestId("control-plane-links")).toBeNull()
  })
})
