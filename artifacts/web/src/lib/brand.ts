/**
 * The brand this Munim instance serves (GET /api/brand), or null in legacy
 * mode — the PilotStore deployment, which keeps its built-in mark and copy. The
 * public demo never asks: it is its own sample brand.
 *
 * With a brand loaded, the tab title becomes "<short name> · Munim".
 */
import { useEffect } from "react"
import { getGetBrandQueryKey, useGetBrand, type BrandProfile } from "@workspace/api-client-react"
import { isDemoMode } from "@/lib/demo-mode"

export function useBrand(): BrandProfile | null {
  const demo = isDemoMode()
  const q = useGetBrand({ query: { queryKey: getGetBrandQueryKey(), enabled: !demo, staleTime: Infinity, retry: false } })
  const brand = demo ? null : (q.data?.brand ?? null)
  useEffect(() => {
    if (brand) document.title = `${brand.shortName} · Munim`
  }, [brand])
  return brand
}

/** The d2c app's pages a brand user may want from Munim (deep links). */
export const CONTROL_PLANE_PATHS = {
  settings: "/app/settings",
  profile: "/app/profile",
  sources: "/app/connectors",
  whatsapp: "/app/whatsapp",
} as const

/**
 * Where this brand's Settings, Business profile, Sources and People live (the
 * d2c control plane), or null. Only a brand user gets one: GET /api/brand
 * carries `controlPlaneUrl` beside a brand, never for legacy or the demo.
 */
export function useControlPlaneUrl(): string | null {
  const demo = isDemoMode()
  const q = useGetBrand({ query: { queryKey: getGetBrandQueryKey(), enabled: !demo, staleTime: Infinity, retry: false } })
  if (demo || !q.data?.brand) return null
  return q.data.controlPlaneUrl ?? null
}

/** A deep link into the control plane: origin + one of CONTROL_PLANE_PATHS. */
export function controlPlaneLink(origin: string, page: keyof typeof CONTROL_PLANE_PATHS): string {
  return `${origin.replace(/\/+$/, "")}${CONTROL_PLANE_PATHS[page]}`
}
