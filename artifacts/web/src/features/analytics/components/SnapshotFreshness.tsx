import { Loader2, RefreshCw } from "lucide-react"
import { useRefreshV3Snapshots, useV3SnapshotStatus } from "../api-v3"
import { dataAsOfLabel, notSyncedLabel } from "../freshness"

function formatDateTime(iso: string): string {
  return new Intl.DateTimeFormat(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(iso))
}

export function SnapshotFreshness({ board }: { board: string }) {
  const status = useV3SnapshotStatus(board)
  const refresh = useRefreshV3Snapshots(board)
  if (!status.data) return null

  const { summary, currentBusinessDate, endpoints, lastRefreshedAt, dataAsOf, generation, schedule, freshness } = status.data
  const asOf =
    dataAsOf ??
    currentBusinessDate ??
    endpoints.find((endpoint) => endpoint.businessDate)?.businessDate ??
    null
  const stale = summary.stale > 0
  const preparingCache = summary.computing > 0 || summary.missing > 0
  // Prefer the completed generation's timestamp (P1) — falls back to the
  // existing per-endpoint lastRefreshedAt when no generation has completed
  // yet (e.g. right after this feature ships, before a first tick runs).
  const effectiveLastRefreshedAt = generation?.latestComplete?.completedAt ?? lastRefreshedAt
  const refreshedLabel = effectiveLastRefreshedAt ? formatDateTime(effectiveLastRefreshedAt) : null
  const nextRefreshLabel = schedule?.nextDueAt ? formatDateTime(schedule.nextDueAt) : null
  const building = generation?.building ?? null
  const buildingProgress = building ? `${Math.max(0, building.total - building.missing)}/${building.total}` : null
  // Only a failure NEWER than the latest complete generation is news; the
  // API keeps the last failure ever recorded, so without this an old 409
  // from days ago kept showing "Last refresh failed" over a board whose
  // every key had since succeeded (seen on dev 8-Sep-2026).
  const rawLastFailure = generation?.lastFailure ?? null
  const latestCompleteAt = generation?.latestComplete?.completedAt ?? null
  const lastFailure =
    rawLastFailure && rawLastFailure.at && latestCompleteAt && new Date(rawLastFailure.at) <= new Date(latestCompleteAt)
      ? null
      : rawLastFailure
  // One line, one fact (Abhishek, 16-Sep-2026). This block used to spend two
  // lines and five facts — cache state, generation counts, the data date, the
  // next scheduled tick, a progress fraction — on a question that is only ever
  // "how old is this?". The rest moves into the tooltip, so nothing is lost for
  // whoever needs it: the spinner already says a refresh is running, and the
  // button beside it is how you force one.
  // A brand with freshness (d2c contract §1) leads with how far its DATA
  // reaches — the sync, not the cache — and says when later time is not synced
  // yet, so an empty stretch never reads as ₹0. Legacy: unchanged.
  const notSynced = freshness ? notSyncedLabel(freshness) : null
  const label = freshness
    ? `${dataAsOfLabel(freshness)}${notSynced ? ` · ${notSynced}` : ""}`
    : refreshedLabel
      ? `Latest data updated on ${refreshedLabel}`
      : "No cached data yet"
  const statusBusy = refresh.isPending || preparingCache
  const detailParts = [
    freshness && refreshedLabel ? `Board updated ${refreshedLabel}` : null,
    !freshness && asOf ? `Data as of ${asOf}` : null,
    nextRefreshLabel ? `Next refresh ${nextRefreshLabel}` : null,
    building ? `Refreshing… (${buildingProgress})` : null,
    stale ? "Showing cached data" : null,
  ].filter((part): part is string => part != null)
  const detail = detailParts.length > 0 ? detailParts.join(" · ") : undefined

  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex items-center gap-2 min-w-0">
        {/* Wraps instead of overflowing (20-Nov-2026): nowrap here was the one
            element that pushed every board wider than a phone screen. The
            refresh button stays on the same line, at the end. */}
        <div
          className="inline-flex items-center gap-1.5 min-w-0 text-[10px] leading-tight"
          style={{
            color: statusBusy || stale ? "var(--warn)" : "var(--mut)",
          }}
          role="status"
          aria-live="polite"
          aria-label={detail ? `${label}; ${detail}` : label}
          title={detail ? `${label} · ${detail}` : label}
        >
          {statusBusy ? (
            <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
          ) : (
            <span
              className="h-1.5 w-1.5 rounded-full"
              style={{ background: stale ? "var(--warn)" : "var(--good)" }}
              aria-hidden="true"
            />
          )}
          <span className="min-w-0">
            {freshness ? dataAsOfLabel(freshness) : label}
            {/* The "not synced yet" tail is desktop-only; the title/aria
                label still carry it on a phone. */}
            {freshness && notSynced ? <span className="max-md:hidden"> · {notSynced}</span> : null}
          </span>
        </div>
        <button
          type="button"
          onClick={() => refresh.mutate()}
          disabled={refresh.isPending}
          data-no-print
          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] border transition-opacity"
          style={{
            color: refresh.isError ? "var(--neg)" : "var(--ink)",
            borderColor: refresh.isError ? "var(--neg)" : "var(--rule2)",
            background: "var(--surface)",
            opacity: refresh.isPending ? 0.55 : 1,
            cursor: refresh.isPending ? "wait" : "pointer",
          }}
          aria-label={refresh.isError ? "Refresh failed" : "Force refresh"}
          title={refresh.isError ? "Refresh failed" : "Force refresh"}
        >
          <RefreshCw className={`h-3 w-3 ${refresh.isPending ? "animate-spin" : ""}`} aria-hidden="true" />
        </button>
      </div>
      {lastFailure && (
        <div className="text-[10px] leading-none" style={{ color: "var(--neg)" }}>
          Last refresh failed — showing previous data
        </div>
      )}
    </div>
  )
}