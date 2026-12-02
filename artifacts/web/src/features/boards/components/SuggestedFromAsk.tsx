/**
 * Metric Dictionary · "Suggested from Ask" (T5, 27-Sep-2026).
 *
 * The rawSpec promotion queue: formulas Ask Munim composed because no named
 * metric fit, aggregated by formula shape and ranked by how many distinct
 * questions asked for them (GET /api/semantic-layer/metric-requests/
 * suggested). Each row is a DRAFT the reviewer can turn into a request with
 * one click — "Request this metric" opens the change-request dialog
 * pre-filled (name, formula in words, example question) and files it on
 * POST /api/semantic-layer/metric-requests with the gap key, so the same
 * gap is never requested twice. Filing registers nothing: a person takes
 * the request through the munim-add-metric skill (approve-first).
 *
 * Hidden entirely when there is nothing to suggest (or the ledger cannot
 * be read) — an advisory list earns its space only when it has something.
 */
import { useEffect, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { Sparkles } from "lucide-react"
import { toast } from "sonner"
import {
  getGetSuggestedMetricsQueryKey,
  setBaseUrl,
  useCreateMetricRequest,
  useGetSuggestedMetrics,
  type SuggestedMetric,
} from "@workspace/api-client-react"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Label } from "@/components/ui/label"

// The generated client is rooted at "/api"; a non-root deployment (BASE_URL
// other than "/") needs the same prefix every hand-written fetch in this
// package uses. Set once, at module load, only when there is one to set.
const BASE = import.meta.env.BASE_URL.replace(/\/$/, "")
if (BASE) setBaseUrl(BASE)

function askedLine(s: SuggestedMetric): string {
  const q = `asked ${s.questions} time${s.questions === 1 ? "" : "s"}`
  const who = s.users > 0 ? ` by ${s.users} ${s.users === 1 ? "person" : "people"}` : ""
  const last = new Date(s.lastSeen)
  const when = Number.isNaN(last.getTime()) ? "" : `, last ${last.toLocaleDateString(undefined, { day: "numeric", month: "short" })}`
  return `${q}${who}${when}`
}

export function SuggestedFromAsk({ minQuestions = 2, days = 30, limit = 20 }: { minQuestions?: number; days?: number; limit?: number } = {}) {
  const { data, isError } = useGetSuggestedMetrics({ minQuestions, days, limit })
  const [requesting, setRequesting] = useState<SuggestedMetric | null>(null)
  const items = data?.items ?? []
  if (isError || items.length === 0) return null

  return (
    <section
      className="mt-6 rounded-[14px] border overflow-hidden"
      style={{ background: "var(--surface)", borderColor: "var(--rule)", boxShadow: "var(--shadow-sm)" }}
      data-testid="suggested-from-ask"
      aria-label="Suggested from Ask"
    >
      <div className="px-5 pt-4 pb-3 flex items-start gap-3 flex-wrap">
        <div className="min-w-0">
          <span className="kicker flex items-center gap-1.5">
            <Sparkles className="w-3 h-3" aria-hidden />
            Suggested from Ask
          </span>
          <p className="mt-1.5 text-[12.5px] max-w-[640px]" style={{ color: "var(--mut)" }}>
            Formulas Munim had to compose because no metric was named for them. Requesting one files it for review — it becomes a
            dictionary metric only once a person adds it.
          </p>
        </div>
      </div>
      <ul className="divide-y" style={{ borderColor: "var(--rule)" }}>
        {items.map((s) => (
          <li key={s.key} className="px-5 py-3 flex items-start gap-4 flex-wrap" data-testid="suggested-metric">
            <div className="flex-1 min-w-[240px]">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-[13.5px] font-medium">{s.draft.displayName}</span>
                <span className="text-[11px] num px-1.5 py-0.5 rounded-[6px]" style={{ background: "var(--surface2)", color: "var(--mut)" }}>
                  {s.table}
                </span>
                {s.alreadyRequested && (
                  <span className="text-[11px] px-1.5 py-0.5 rounded-[6px]" style={{ background: "var(--acc-soft, var(--surface2))", color: "var(--acc)" }}>
                    Requested
                  </span>
                )}
              </div>
              <p className="mt-1 text-[12.5px]" style={{ color: "var(--mut)" }}>
                {s.draft.formulaDescription}
              </p>
              <p className="mt-1 text-[11.5px] num" style={{ color: "var(--mut2)" }}>
                {askedLine(s)}
                {s.exampleQuestion ? ` · e.g. “${s.exampleQuestion}”` : ""}
              </p>
            </div>
            <button
              type="button"
              disabled={s.alreadyRequested}
              onClick={() => setRequesting(s)}
              data-testid="request-suggested-metric"
              className="self-center rounded-[10px] px-3 py-1.5 text-[12.5px] font-medium border disabled:opacity-50"
              style={{ borderColor: "var(--rule2)", color: s.alreadyRequested ? "var(--mut)" : "var(--acc)" }}
            >
              {s.alreadyRequested ? "Already requested" : "Request this metric"}
            </button>
          </li>
        ))}
      </ul>
      {requesting && <RequestSuggestedMetricDialog suggestion={requesting} onClose={() => setRequesting(null)} />}
    </section>
  )
}

function RequestSuggestedMetricDialog({ suggestion, onClose }: { suggestion: SuggestedMetric; onClose: () => void }) {
  const qc = useQueryClient()
  const [title, setTitle] = useState(suggestion.draft.displayName)
  const [description, setDescription] = useState("")
  useEffect(() => {
    const example = suggestion.exampleQuestion ? `\n\nExample question: ${suggestion.exampleQuestion}` : ""
    setTitle(suggestion.draft.displayName)
    setDescription(`${suggestion.draft.formulaDescription}${example}`)
  }, [suggestion])

  const file = useCreateMetricRequest({
    mutation: {
      onSuccess: () => {
        qc.invalidateQueries({ queryKey: getGetSuggestedMetricsQueryKey() })
        toast("Metric request filed")
        onClose()
      },
      onError: (err) => {
        const status = (err as { status?: number })?.status
        toast(status === 409 ? "This metric is already requested" : "Couldn't file that request")
        if (status === 409) {
          qc.invalidateQueries({ queryKey: getGetSuggestedMetricsQueryKey() })
          onClose()
        }
      },
    },
  })

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>Request a metric</DialogTitle>
          <DialogDescription>
            Drafted from {suggestion.questions} question{suggestion.questions === 1 ? "" : "s"} on {suggestion.table}. Suggested name{" "}
            <span className="num">{suggestion.draft.name}</span>, unit {suggestion.draft.unit} — a reviewer confirms both.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div>
            <Label htmlFor="suggested-metric-title">Metric</Label>
            <Input id="suggested-metric-title" value={title} onChange={(e) => setTitle(e.target.value)} className="mt-1" />
          </div>
          <div>
            <Label htmlFor="suggested-metric-description">What it should compute</Label>
            <Textarea
              id="suggested-metric-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={5}
              className="mt-1 text-[13px]"
            />
          </div>
        </div>
        <DialogFooter>
          <button type="button" onClick={onClose} className="rounded-[10px] px-3 py-1.5 text-[12.5px]" style={{ color: "var(--mut)" }}>
            Cancel
          </button>
          <button
            type="button"
            data-testid="file-suggested-metric"
            disabled={!title.trim() || !description.trim() || file.isPending}
            onClick={() =>
              file.mutate({
                data: {
                  metricName: title.trim(),
                  tableName: suggestion.table,
                  requestType: "add_metric",
                  description: description.trim(),
                  sourceGapKey: suggestion.key,
                  draft: suggestion.draft,
                },
              })
            }
            className="rounded-[10px] px-4 py-1.5 text-[12.5px] font-medium disabled:opacity-50"
            style={{ background: "var(--acc)", color: "#fff" }}
          >
            {file.isPending ? "Filing…" : "File request"}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export default SuggestedFromAsk
