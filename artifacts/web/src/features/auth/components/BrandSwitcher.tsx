/**
 * Super admins only — "Acting in: <brand>" (two-tier admin, 5-Oct-2026).
 *
 * A super admin administers the demo and every brand, but each request runs
 * as one brand. This picks which one for the session
 * (POST /api/auth/acting-brand, logged on the server); "Your own (<brand>)"
 * returns to the account's brand, which is therefore not listed a second time. The page reloads after a switch so every board, draft
 * and cache is read again as the new brand — nothing from the old brand
 * stays on screen. Renders nothing for anyone else.
 */
import { useState } from "react"
import { getAuthBrandsQueryKey, setBaseUrl, useAuthBrands, useAuthSetActingBrand } from "@workspace/api-client-react"
import { toast } from "sonner"
import { useAuth } from "../context/AuthContext"

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "")
if (BASE) setBaseUrl(BASE)

const OWN = "__own__"

export function BrandSwitcher() {
  const { user } = useAuth()
  const isSuperAdmin = Boolean(user?.isSuperAdmin)
  const { data } = useAuthBrands({ query: { queryKey: getAuthBrandsQueryKey(), enabled: isSuperAdmin, staleTime: 60_000 } })
  const [pending, setPending] = useState(false)
  const switchBrand = useAuthSetActingBrand({
    mutation: {
      retry: false,
      onSuccess: () => window.location.reload(),
      onError: () => {
        setPending(false)
        toast("Couldn't switch brand")
      },
    },
  })
  if (!isSuperAdmin || !data || data.brands.length < 2) return null

  const own = data.brands.find((b) => b.id === data.ownBrandId)
  const others = data.brands.filter((b) => b.id !== own?.id)
  // Acting in one's own brand is the same as "Your own".
  const value = !data.actingBrandId || data.actingBrandId === own?.id ? OWN : data.actingBrandId
  return (
    <label className="block mb-2" data-testid="brand-switcher">
      <span className="block text-[10px] mb-1" style={{ color: "var(--mut2)" }}>
        Super admin · acting in
      </span>
      <select
        value={value}
        disabled={pending}
        aria-label="Act in brand"
        onChange={(e) => {
          setPending(true)
          switchBrand.mutate({ data: { brandId: e.target.value === OWN ? null : e.target.value } })
        }}
        className="w-full h-7 rounded-[8px] border px-1.5 text-[11.5px] bg-transparent"
        style={{ borderColor: "var(--rule2)", color: "var(--ink)" }}
      >
        <option value={OWN}>{own ? `Your own (${own.name})` : "Your own brand"}</option>
        {others.map((b) => (
          <option key={b.id} value={b.id}>
            {b.name}
          </option>
        ))}
      </select>
    </label>
  )
}

export default BrandSwitcher
