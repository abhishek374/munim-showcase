/**
 * Config · Delivery Log — its own screen in v2, split out of the Pulses page.
 *
 * The backend already existed (GET /api/whatsapp/subscriptions/delivery-log
 * over the pulse_delivery_log table); this surfaces it.
 */
import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { Skeleton } from "@/components/ui/skeleton"
import { DataTable, Th, Td, Tr } from "@/features/boards/components/BoardChrome"
import { REPORT_LABELS } from "@/features/pulse/labels"

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "")

interface LogRow {
  id: string
  scheduledFor: string
  sentAt: string | null
  status: string
  reason: string | null
  reportType: string | null
  scope: string | null
  channelName: string | null
  channelJid: string | null
}

type Filter = "all" | "delivered" | "failed"

const FILTERS: { key: Filter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "delivered", label: "Delivered" },
  { key: "failed", label: "Failed" },
]

const EMPTY_COPY: Record<Filter, string> = {
  all: "Nothing dispatched yet — reports appear here once the scheduler fires.",
  delivered: "No delivered dispatches yet — reports appear here once the scheduler fires.",
  failed: "No failed dispatches — reports appear here once the scheduler fires.",
}

/**
 * The DB status vocabulary is wider than the design's two states:
 * sending | sent | unknown | skipped_* | failed. Mapping them to three buckets
 * rather than dropping the ones the design didn't name — a skipped or unknown
 * dispatch is exactly what someone opens this screen to find.
 */
function presentation(status: string): { label: string; tone: "pos" | "neg" | "mut" } {
  switch (status) {
    case "sent":
      return { label: "Delivered", tone: "pos" }
    case "failed":
      return { label: "Failed", tone: "neg" }
    case "sending":
      return { label: "Sending", tone: "mut" }
    case "unknown":
      return { label: "Unknown", tone: "neg" }
    default:
      if (status.startsWith("skipped")) {
        return { label: `Skipped · ${status.replace("skipped_", "").replace(/_/g, " ")}`, tone: "mut" }
      }
      return { label: status, tone: "mut" }
  }
}

function bucket(status: string): Filter {
  if (status === "sent") return "delivered"
  if (status === "failed" || status === "unknown") return "failed"
  return "all"
}

function when(iso: string): string {
  const d = new Date(iso)
  return `${d.toLocaleDateString("en-IN", { day: "2-digit", month: "short" })} ${d.toLocaleTimeString(
    "en-IN",
    { hour: "2-digit", minute: "2-digit", hour12: false },
  )}`
}

export default function DeliveryLog() {
  const [filter, setFilter] = useState<Filter>("all")

  const { data, isLoading, isError } = useQuery<LogRow[]>({
    queryKey: ["delivery-log"],
    queryFn: async () => {
      const r = await fetch(`${BASE}/api/whatsapp/subscriptions/delivery-log?limit=50`, {
        credentials: "include",
      })
      if (!r.ok) throw new Error(String(r.status))
      return r.json()
    },
    refetchInterval: 30_000,
  })

  const rows = (data ?? []).filter((r) => filter === "all" || bucket(r.status) === filter)

  return (
    <div className="px-6 md:px-8 py-7 pb-16 max-w-[1280px] mx-auto w-full animate-rise">
      <div className="flex items-end justify-between gap-4 flex-wrap">
        <div>
          <span className="kicker">Config · delivery</span>
          <h1
            className="mt-3.5 font-semibold"
            style={{ fontSize: "clamp(26px, 3vw, 38px)", lineHeight: 1.1, letterSpacing: "-0.02em" }}
          >
            Delivery Log
          </h1>
          <p className="mt-2 text-sm" style={{ color: "var(--mut)" }}>
            Last 50 dispatches across every pulse · auto-refreshes every 30s
          </p>
        </div>

        <div
          className="flex items-center rounded-[9px] border p-0.5"
          style={{ borderColor: "var(--rule2)" }}
        >
          {FILTERS.map((f) => {
            const active = f.key === filter
            return (
              <button
                key={f.key}
                onClick={() => setFilter(f.key)}
                className="rounded-[7px] px-3 py-1 text-[12px] font-medium transition-colors"
                style={{
                  background: active ? "var(--acc)" : "transparent",
                  color: active ? "#fff" : "var(--mut)",
                }}
              >
                {f.label}
              </button>
            )
          })}
        </div>
      </div>

      <section
        className="mt-6 rounded-[14px] border overflow-hidden"
        style={{ background: "var(--surface)", borderColor: "var(--rule)", boxShadow: "var(--shadow-sm)" }}
      >
        {isLoading ? (
          <div className="p-5 space-y-2.5">
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} className="h-6 w-full" />
            ))}
          </div>
        ) : isError ? (
          <p className="p-5 text-[13px]" style={{ color: "var(--mut)" }}>
            Couldn&rsquo;t load the delivery log.
          </p>
        ) : rows.length === 0 ? (
          <p className="p-5 text-[13px]" style={{ color: "var(--mut)" }}>
            {EMPTY_COPY[filter]}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <DataTable>
              <thead className="[&_th]:pt-2">
                <tr>
                  <Th>When</Th>
                  <Th>Pulse</Th>
                  <Th>Channel</Th>
                  <Th>Scope</Th>
                  <Th align="right">Status</Th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const p = presentation(r.status)
                  const colour =
                    p.tone === "pos" ? "var(--pos)" : p.tone === "neg" ? "var(--acc)" : "var(--mut2)"
                  return (
                    <Tr key={r.id}>
                      <Td mono>{when(r.sentAt ?? r.scheduledFor)}</Td>
                      <Td>{r.reportType ? (REPORT_LABELS[r.reportType] ?? r.reportType) : "—"}</Td>
                      <Td>
                        {r.channelName ?? (
                          <span style={{ color: "var(--mut2)" }}>Unlinked</span>
                        )}
                      </Td>
                      <Td>
                        <span style={{ color: "var(--mut)" }}>{r.scope ?? "—"}</span>
                      </Td>
                      <Td align="right">
                        <span style={{ color: colour }}>{p.label}</span>
                        {r.reason && (
                          <span className="block text-[10.5px]" style={{ color: "var(--mut2)" }}>
                            {r.reason}
                          </span>
                        )}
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
