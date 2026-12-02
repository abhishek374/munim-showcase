/**
 * Config · Targets — any metric, any grain.
 *
 * Was a static store × revenue table. v2 makes it a metric × grain matrix with
 * click-to-edit values, an Upload plan action and a "Set with Munim" path.
 */
import { useMemo, useState } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { Redirect, useLocation } from "wouter"
import { Upload } from "lucide-react"
import { toast } from "sonner"
import { Skeleton } from "@/components/ui/skeleton"
import { MunimGlyph } from "@/components/MunimGlyph"
import { DataTable, Th, Td, Tr, inr, num } from "@/features/boards/components/BoardChrome"
import { useCapabilitiesState, useHasTargets } from "@/features/boards/capabilities"

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "")

const METRICS = [
  { key: "revenue", label: "Revenue", unit: "inr" },
  { key: "bills", label: "Bills", unit: "count" },
  { key: "sellThrough", label: "Sell-through %", unit: "pct" },
  { key: "attachRate", label: "Attach rate", unit: "num" },
] as const

const GRAINS = [
  { key: "store", label: "Store", entity: "Store" },
  { key: "category", label: "Category", entity: "Category" },
  { key: "region", label: "Region", entity: "Region" },
  { key: "network", label: "Network", entity: "Network" },
] as const

type MetricKey = (typeof METRICS)[number]["key"]
type GrainKey = (typeof GRAINS)[number]["key"]

interface TargetRow {
  id?: string
  storeId: string
  entityLabel?: string
  metric: string
  grain: string
  period: string
  value: number
}

const PERIOD = "2026-08"

function format(value: number, unit: string): string {
  if (unit === "inr") return inr(value)
  if (unit === "pct") return `${value}%`
  return num(value)
}

function TargetsPage() {
  const [metric, setMetric] = useState<MetricKey>("revenue")
  const [grain, setGrain] = useState<GrainKey>("store")
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState("")
  const [, navigate] = useLocation()
  const qc = useQueryClient()

  const activeMetric = METRICS.find((m) => m.key === metric)!
  const activeGrain = GRAINS.find((g) => g.key === grain)!

  const { data, isLoading, isError } = useQuery<TargetRow[]>({
    queryKey: ["targets", metric, grain],
    queryFn: async () => {
      const r = await fetch(`${BASE}/api/targets?metric=${metric}&grain=${grain}&period=${PERIOD}`, {
        credentials: "include",
      })
      if (!r.ok) throw new Error(String(r.status))
      return r.json()
    },
  })

  const save = useMutation({
    mutationFn: async (input: { entityId: string; entityLabel?: string; value: number }) => {
      const r = await fetch(`${BASE}/api/targets`, {
        method: "PATCH",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...input, metric, grain, period: PERIOD }),
      })
      if (!r.ok) throw new Error(await r.text())
      return r.json()
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["targets"] })
      // MTD pace everywhere reads these, so the boards must refetch too.
      qc.invalidateQueries({ queryKey: ["network"] })
      toast("Target saved")
    },
    onError: () => toast("Couldn't save that target"),
  })

  const rows = useMemo(
    () => [...(data ?? [])].sort((a, b) => (b.value ?? 0) - (a.value ?? 0)),
    [data],
  )

  function commit(row: TargetRow) {
    const v = Number(draft.replace(/[^0-9.]/g, ""))
    setEditing(null)
    if (!Number.isFinite(v) || v < 0 || v === row.value) return
    save.mutate({ entityId: row.storeId, entityLabel: row.entityLabel, value: v })
  }

  return (
    <div className="px-6 md:px-8 py-7 pb-16 max-w-[1280px] mx-auto w-full animate-rise">
      <div className="flex items-end justify-between gap-4 flex-wrap">
        <div>
          <span className="kicker">Config · planning</span>
          <h1
            className="mt-3.5 font-semibold"
            style={{ fontSize: "clamp(26px, 3vw, 38px)", lineHeight: 1.1, letterSpacing: "-0.02em" }}
          >
            Targets
          </h1>
          <p className="mt-2 text-sm max-w-[620px]" style={{ color: "var(--mut)" }}>
            Plan numbers by metric and grain. Revenue targets drive MTD pace everywhere it appears.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() =>
              // Parsing + column mapping is listed as remaining work in the
              // handoff. Saying so beats a picker that drops the file.
              toast("Upload plan isn't wired up yet", {
                description: "CSV/XLSX parsing and column mapping are still to build.",
              })
            }
            className="flex items-center gap-2 rounded-[9px] border px-3 py-2 text-[12.5px]"
            style={{ borderColor: "var(--rule2)", color: "var(--ink)" }}
          >
            <Upload className="w-3.5 h-3.5" />
            Upload plan
          </button>
          <button
            onClick={() =>
              navigate(
                `/ask?ctx=tile&ref=${encodeURIComponent(`targets:${metric}:${grain}`)}&label=${encodeURIComponent(
                  `Targets · ${activeMetric.label} by ${activeGrain.label}`,
                )}`,
              )
            }
            className="flex items-center gap-2 rounded-[10px] px-3.5 py-2 text-[12.5px] font-medium"
            style={{ background: "var(--acc)", color: "#fff" }}
          >
            <MunimGlyph size={14} />
            Set with Munim
          </button>
        </div>
      </div>

      {/* Metric × grain */}
      <div className="mt-5 flex flex-wrap items-center gap-4">
        <Segmented
          label="Metric"
          options={METRICS.map((m) => ({ key: m.key, label: m.label }))}
          value={metric}
          onChange={(v) => setMetric(v as MetricKey)}
        />
        <Segmented
          label="Grain"
          options={GRAINS.map((g) => ({ key: g.key, label: g.label }))}
          value={grain}
          onChange={(v) => setGrain(v as GrainKey)}
        />
      </div>

      <section
        className="mt-4 rounded-[14px] border overflow-hidden"
        style={{ background: "var(--surface)", borderColor: "var(--rule)", boxShadow: "var(--shadow-sm)" }}
      >
        {isLoading ? (
          <div className="p-5 space-y-2.5">
            {Array.from({ length: 8 }).map((_, i) => (
              <Skeleton key={i} className="h-6 w-full" />
            ))}
          </div>
        ) : isError ? (
          <p className="p-5 text-[13px]" style={{ color: "var(--mut)" }}>
            Couldn&rsquo;t load targets.
          </p>
        ) : rows.length === 0 ? (
          // Only store-grain revenue/bills/avgBill are seeded, so most
          // metric × grain pairs are genuinely empty. Say that plainly.
          <p className="p-5 text-[13px]" style={{ color: "var(--mut)" }}>
            No {activeMetric.label.toLowerCase()} targets set at {activeGrain.label.toLowerCase()}{" "}
            grain for {PERIOD}. Set one with Munim, or upload a plan.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <DataTable>
              <thead className="[&_th]:pt-2">
                <tr>
                  <Th>{activeGrain.entity}</Th>
                  <Th align="right">{activeMetric.label} · {PERIOD}</Th>
                  <Th align="right">Share</Th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const total = rows.reduce((s, x) => s + (x.value ?? 0), 0)
                  const isEditing = editing === r.storeId
                  return (
                    <Tr key={`${r.storeId}-${r.metric}`}>
                      <Td>{r.entityLabel ?? r.storeId}</Td>
                      <Td align="right">
                        {isEditing ? (
                          <input
                            autoFocus
                            value={draft}
                            onChange={(e) => setDraft(e.target.value)}
                            onBlur={() => commit(r)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") commit(r)
                              if (e.key === "Escape") setEditing(null)
                            }}
                            className="num w-32 text-right rounded-[7px] border px-2 py-1 outline-none"
                            style={{
                              background: "var(--bg)",
                              borderColor: "var(--acc)",
                              color: "var(--ink)",
                            }}
                          />
                        ) : (
                          <button
                            onClick={() => {
                              setEditing(r.storeId)
                              setDraft(String(r.value))
                            }}
                            className="num rounded-[7px] px-2 py-1 transition-colors"
                            title="Click to edit"
                            onMouseEnter={(e) => (e.currentTarget.style.background = "var(--hov)")}
                            onMouseLeave={(e) => (e.currentTarget.style.background = "")}
                          >
                            {format(r.value, activeMetric.unit)}
                          </button>
                        )}
                      </Td>
                      <Td align="right" mono>
                        <span style={{ color: "var(--mut2)" }}>
                          {total > 0 ? `${((r.value / total) * 100).toFixed(1)}%` : "—"}
                        </span>
                      </Td>
                    </Tr>
                  )
                })}
              </tbody>
            </DataTable>
          </div>
        )}
      </section>
    </div>
  )
}

function Segmented({
  label,
  options,
  value,
  onChange,
}: {
  label: string
  options: { key: string; label: string }[]
  value: string
  onChange: (v: string) => void
}) {
  return (
    <div className="flex items-center gap-2">
      <span className="text-[11px] font-semibold tracking-[0.05em]" style={{ color: "var(--mut2)" }}>
        {label.toUpperCase()}
      </span>
      <div className="flex items-center rounded-[9px] border p-0.5" style={{ borderColor: "var(--rule2)" }}>
        {options.map((o) => {
          const active = o.key === value
          return (
            <button
              key={o.key}
              onClick={() => onChange(o.key)}
              className="rounded-[7px] px-2.5 py-1 text-[12px] font-medium transition-colors"
              style={{
                background: active ? "var(--acc)" : "transparent",
                color: active ? "#fff" : "var(--mut)",
              }}
            >
              {o.label}
            </button>
          )
        })}
      </div>
    </div>
  )
}

/**
 * A brand with no targets data has no Targets page (capability gating:
 * hidden, never empty). The sidebar and the Config landing drop the link; a
 * typed or bookmarked /targets goes back to Config. Legacy (the demo) keeps it.
 */
export default function Targets() {
  const { loaded } = useCapabilitiesState()
  const hasTargets = useHasTargets()
  if (loaded && !hasTargets) return <Redirect to="/config" />
  return <TargetsPage />
}
