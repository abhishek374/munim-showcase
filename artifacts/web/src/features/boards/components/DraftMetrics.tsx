/**
 * Metric Dictionary · Drafts (5-Oct-2026).
 *
 * Every draft metric — a metric_request row (GET /api/semantic-layer/
 * metric-requests). A draft lands here when someone tells Ask "yes, save it
 * as a draft metric" after an answer built a formula no metric covers, or
 * files one from "Suggested from Ask". Nothing is saved without that yes.
 *
 * Laid out like a dictionary domain section (one card, one-line rows) so a
 * draft reads like the metric it may become; the row opens a detail sheet,
 * like a metric's, which is where an admin approves or rejects it (PATCH
 * …/metric-requests/:id). Approving registers nothing: the daily job merges
 * approved drafts into the semantic layer through the munim-add-metric skill.
 */
import { useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import {
  getListMetricRequestsQueryKey,
  setBaseUrl,
  useListMetricRequests,
  useReviewMetricRequest,
  type MetricRequest,
} from "@workspace/api-client-react"
import { Skeleton } from "@/components/ui/skeleton"
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { useAuth } from "@/features/auth"

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "")
if (BASE) setBaseUrl(BASE)

type StatusFilter = "open" | "approved" | "rejected" | "all"
const OPEN = new Set(["pending", "acknowledged"])

const STATUS_STYLE: Record<string, { label: string; bg: string; fg: string }> = {
  pending: { label: "Pending review", bg: "var(--hov)", fg: "var(--mut)" },
  acknowledged: { label: "Pending review", bg: "var(--hov)", fg: "var(--mut)" },
  approved: { label: "Approved", bg: "color-mix(in srgb, #2e7d32 12%, transparent)", fg: "#2e7d32" },
  rejected: { label: "Rejected", bg: "color-mix(in srgb, #b3261e 10%, transparent)", fg: "#b3261e" },
}

function matches(r: MetricRequest, f: StatusFilter): boolean {
  if (f === "all") return true
  if (f === "open") return OPEN.has(r.status)
  return r.status === f
}

function day(iso: string | null | undefined): string {
  if (!iso) return ""
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString(undefined, { day: "numeric", month: "short" })
}

/** The formula in the owner's words: a custom formula's own definition, else
 *  the reviewer description up to its technical tail (the same rule as the
 *  server's draft-metric-offer.ts plainFormula). */
function plainFormula(r: MetricRequest): string {
  const own = (r.draft?.spec as { derived?: { definition?: string } } | undefined)?.derived?.definition?.trim()
  const text = own || (r.draft?.formulaDescription ?? "").split(" — ")[0]!.trim()
  return text.replace(/[.\s]+$/, "") || r.description
}

/** The open-draft count, for the dictionary's "Drafts N" toggle. */
export function useOpenDraftCount(): number | null {
  const { data } = useListMetricRequests()
  return Array.isArray(data) ? data.filter((r) => OPEN.has(r.status)).length : null
}

export function DraftMetrics({ search = "" }: { search?: string }) {
  const { data, isLoading, isError } = useListMetricRequests()
  const { user } = useAuth()
  const [filter, setFilter] = useState<StatusFilter>("open")
  const [openId, setOpenId] = useState<string | null>(null)
  const q = search.trim().toLowerCase()
  const all = Array.isArray(data) ? data : []
  const rows = all.filter(
    (r) =>
      matches(r, filter) &&
      (!q ||
        [r.metricName, r.description, r.tableName, r.draft?.displayName, r.draft?.formulaDescription]
          .filter(Boolean)
          .some((t) => String(t).toLowerCase().includes(q))),
  )
  const count = (f: StatusFilter) => all.filter((r) => matches(r, f)).length
  const open = all.find((r) => r.id === openId) ?? null

  return (
    <section data-testid="draft-metrics" aria-label="Draft metrics">
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Draft status">
        {(
          [
            ["open", "Pending"],
            ["approved", "Approved"],
            ["rejected", "Rejected"],
            ["all", "All"],
          ] as const
        ).map(([f, label]) => {
          const on = filter === f
          return (
            <button
              key={f}
              type="button"
              aria-pressed={on}
              onClick={() => setFilter(f)}
              className="rounded-full border px-3 py-1 text-[12px] font-medium transition-colors"
              style={{
                background: on ? "var(--acc)" : "transparent",
                borderColor: on ? "var(--acc)" : "var(--rule2)",
                color: on ? "#fff" : "var(--mut)",
              }}
            >
              {label} <span className="num opacity-70">{count(f)}</span>
            </button>
          )
        })}
      </div>
      <p className="mt-3 text-[12px]" style={{ color: "var(--mut2)" }}>
        Saved from Ask when you said yes to keeping a formula. Open a draft to see its formula
        {user?.isAdmin ? " and approve or reject it" : ""}; approved drafts are added to the dictionary by the daily job.
      </p>

      <div
        className="mt-3 rounded-[14px] border overflow-hidden"
        style={{ background: "var(--surface)", borderColor: "var(--rule)", boxShadow: "var(--shadow-sm)" }}
      >
        <header className="flex items-baseline gap-2 px-4 pt-3 pb-2">
          <h2 className="text-[13px] font-semibold">Drafts</h2>
          <span className="num text-[11px]" style={{ color: "var(--mut2)" }}>
            {rows.length}
          </span>
        </header>
        {isLoading ? (
          <div className="px-4 pb-3 space-y-2.5">
            {Array.from({ length: 3 }).map((_, i) => (
              <Skeleton key={i} className="h-9 w-full" />
            ))}
          </div>
        ) : isError && !Array.isArray(data) ? (
          <p className="border-t px-4 py-3 text-[13px]" style={{ color: "var(--mut)", borderColor: "var(--rule)" }}>
            Couldn&rsquo;t load the drafts.
          </p>
        ) : rows.length === 0 ? (
          <p
            className="border-t px-4 py-3 text-[13px]"
            style={{ color: "var(--mut)", borderColor: "var(--rule)" }}
            data-testid="drafts-empty"
          >
            {all.length === 0
              ? "No draft metrics yet. When Ask builds a formula no metric covers, it offers to save it — say yes and it lands here."
              : "No drafts match this filter."}
          </p>
        ) : (
          <ul>
            {rows.map((r) => (
              <DraftRow key={r.id} request={r} onOpen={() => setOpenId(r.id)} />
            ))}
          </ul>
        )}
      </div>
      {open && <DraftSheet request={open} canReview={!!user?.isAdmin} onClose={() => setOpenId(null)} />}
    </section>
  )
}

function StatusBadge({ status }: { status: string }) {
  const style = STATUS_STYLE[status] ?? STATUS_STYLE.pending!
  return (
    <span
      className="shrink-0 whitespace-nowrap text-[10.5px] font-semibold rounded-[5px] px-1.5 py-0.5"
      style={{ background: style.bg, color: style.fg }}
    >
      {style.label}
    </span>
  )
}

/** One line, like a dictionary metric row: badge, name, plain formula, when, status. */
function DraftRow({ request: r, onOpen }: { request: MetricRequest; onOpen: () => void }) {
  const title = r.draft?.displayName || r.metricName || "Untitled metric"
  const plain = plainFormula(r)
  return (
    <li
      className="group flex items-center gap-3 border-t px-4 py-2 cursor-pointer hover:bg-[var(--hov)] transition-colors"
      style={{ borderColor: "var(--rule)" }}
      onClick={onOpen}
      data-testid="draft-metric"
    >
      <span className="w-[34px] shrink-0">
        <span
          className="inline-block text-[10px] font-semibold rounded-[5px] px-1.5 py-0.5"
          style={{ border: "1px dashed var(--rule2)", color: "var(--mut)" }}
        >
          draft
        </span>
      </span>
      <span className="min-w-0 flex-1 flex flex-col">
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            onOpen()
          }}
          aria-label={`Open draft ${title}`}
          className="truncate text-left text-[13.5px] font-medium hover:underline underline-offset-2"
        >
          {title}
        </button>
        <span className="block truncate text-[12px]" style={{ color: "var(--mut)" }} title={plain} data-testid="draft-formula">
          {plain}
        </span>
      </span>
      <span className="hidden sm:block shrink-0 text-right text-[11.5px] w-[90px] truncate" style={{ color: "var(--mut2)" }}>
        Saved {day(r.submittedAt)}
      </span>
      <StatusBadge status={r.status} />
    </li>
  )
}

/** The draft's detail, like a metric's sheet — and where an admin reviews it. */
function DraftSheet({ request: r, canReview, onClose }: { request: MetricRequest; canReview: boolean; onClose: () => void }) {
  const qc = useQueryClient()
  const [note, setNote] = useState("")
  const review = useReviewMetricRequest({
    mutation: {
      // A visible error and a manual retry — no automatic mutation retry
      // (TanStack's mutation retry hangs the promise in this app).
      retry: false,
      onSuccess: (updated) => {
        qc.invalidateQueries({ queryKey: getListMetricRequestsQueryKey() })
        toast(updated.status === "approved" ? "Draft approved — the daily job will add it" : "Draft rejected")
      },
      onError: (err) => {
        const status = (err as { status?: number })?.status
        toast(
          status === 409
            ? "Someone already reviewed this draft"
            : status === 403
              ? "Only an admin can review drafts"
              : "Couldn't update that draft",
        )
        if (status === 409) qc.invalidateQueries({ queryKey: getListMetricRequestsQueryKey() })
      },
    },
  })
  const title = r.draft?.displayName || r.metricName || "Untitled metric"
  const open = OPEN.has(r.status)
  const act = (status: "approved" | "rejected") => review.mutate({ id: r.id, data: { status, note: note.trim() || null } })
  const facts: [string, string | null | undefined][] = [
    ["Table", r.tableName],
    ["Unit", r.draft?.unit],
    ["Kind", r.draft?.kind],
    ["Suggested name", r.draft?.name],
    ["Saved", day(r.submittedAt)],
    ["Reviewed", r.reviewedAt ? `${day(r.reviewedAt)}${r.reviewNote ? ` — ${r.reviewNote}` : ""}` : null],
  ]

  return (
    <Sheet open onOpenChange={(v) => !v && onClose()}>
      <SheetContent side="right" className="w-full sm:max-w-[440px] flex flex-col p-0 gap-0" style={{ background: "var(--bg)" }}>
        <SheetHeader className="px-4 py-3 border-b" style={{ borderColor: "var(--rule)", background: "var(--surface)" }}>
          <SheetTitle className="text-[14px] flex items-center gap-2">
            <span className="flex-1 min-w-0">
              <span className="block">{title}</span>
              <span className="num block text-[10.5px] font-normal mt-0.5" style={{ color: "var(--mut2)" }}>
                Draft metric{r.draft?.name ? ` · ${r.draft.name}` : ""}
              </span>
            </span>
            <StatusBadge status={r.status} />
          </SheetTitle>
        </SheetHeader>
        <div className="flex-1 overflow-y-auto px-6 pt-4 pb-6 space-y-3" data-testid="draft-detail">
          <p className="text-[13px]" style={{ color: "var(--ink)" }}>
            {plainFormula(r)}
          </p>
          {r.draft?.formulaDescription && (
            <div>
              <div className="text-[10px] font-semibold uppercase mb-1" style={{ letterSpacing: "0.05em", color: "var(--mut2)" }}>
                Formula
              </div>
              <span
                className="num block whitespace-pre-wrap text-[11.5px]"
                style={{ color: "var(--acc)", lineHeight: 1.4, overflowWrap: "anywhere" }}
              >
                {r.draft.formulaDescription}
              </span>
            </div>
          )}
          <div>
            <div className="text-[10px] font-semibold uppercase mb-1" style={{ letterSpacing: "0.05em", color: "var(--mut2)" }}>
              Asked as
            </div>
            <p className="text-[12.5px]" style={{ color: "var(--mut)" }}>
              {r.description}
            </p>
          </div>
          <dl className="grid grid-cols-[110px_1fr] gap-x-3 gap-y-1.5 text-[12px]">
            {facts
              .filter(([, v]) => v)
              .map(([k, v]) => (
                <div key={k} className="contents">
                  <dt style={{ color: "var(--mut2)" }}>{k}</dt>
                  <dd style={{ color: "var(--mut)" }}>{v}</dd>
                </div>
              ))}
          </dl>
          {open && canReview && (
            <div className="pt-3 border-t space-y-2" style={{ borderColor: "var(--rule)" }} data-testid="draft-review">
              <input
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Note for the record (optional)"
                aria-label={`Review note for ${title}`}
                className="h-8 w-full rounded-[8px] border px-2 text-[12px] bg-transparent"
                style={{ borderColor: "var(--rule2)" }}
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  disabled={review.isPending}
                  onClick={() => act("rejected")}
                  aria-label={`Reject ${title}`}
                  className="rounded-[9px] border px-3 py-1.5 text-[12px] disabled:opacity-50"
                  style={{ borderColor: "var(--rule2)", color: "#b3261e" }}
                >
                  Reject
                </button>
                <button
                  type="button"
                  disabled={review.isPending}
                  onClick={() => act("approved")}
                  aria-label={`Approve ${title}`}
                  className="rounded-[9px] px-3 py-1.5 text-[12px] font-medium disabled:opacity-50"
                  style={{ background: "var(--acc)", color: "#fff" }}
                >
                  {review.isPending ? "Saving…" : "Approve"}
                </button>
              </div>
              <p className="text-[11px]" style={{ color: "var(--mut2)" }}>
                Approving doesn&rsquo;t add it yet — the daily job merges approved drafts into the dictionary.
              </p>
            </div>
          )}
          {open && !canReview && (
            <p className="pt-3 border-t text-[12px]" style={{ color: "var(--mut2)", borderColor: "var(--rule)" }}>
              Waiting for an admin to review it.
            </p>
          )}
        </div>
      </SheetContent>
    </Sheet>
  )
}

export default DraftMetrics
