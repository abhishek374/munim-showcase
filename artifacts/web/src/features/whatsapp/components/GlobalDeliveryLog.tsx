import { useQuery } from '@tanstack/react-query'
import { Spinner } from '@/components/ui/spinner'
import { AlertCircle, List } from 'lucide-react'
import type { Subscription } from '../types'
import { fetchGlobalDeliveryLog } from '../api'
import { REPORT_TYPES, statusColor, statusLabel } from '../constants'

// ── Global delivery log tab ───────────────────────────────────────────────────

export function GlobalDeliveryLog({ subscriptions }: { subscriptions: Subscription[] }) {
  const { data: log = [], isLoading, error, dataUpdatedAt } = useQuery({
    queryKey: ['global-delivery-log'],
    queryFn: fetchGlobalDeliveryLog,
    refetchInterval: 30_000,
  })

  const subMap = new Map(subscriptions.map((s) => [s.id, s]))

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-40">
        <Spinner className="w-5 h-5 text-muted-foreground" />
        <span className="ml-2 text-muted-foreground text-sm">Loading delivery log…</span>
      </div>
    )
  }

  if (error) {
    return (
      <div className="flex items-center gap-2 text-destructive text-sm p-4">
        <AlertCircle className="w-4 h-4" />
        <span>Failed to load delivery log</span>
      </div>
    )
  }

  return (
    <div>
      <div className="flex items-center justify-between mb-3">
        <div>
          <h2 className="text-sm font-semibold">Delivery Log</h2>
          <p className="text-xs text-muted-foreground mt-0.5">Last 50 dispatches across all subscriptions · auto-refreshes every 30s</p>
        </div>
        <span className="text-xs text-muted-foreground">
          Updated {dataUpdatedAt ? new Date(dataUpdatedAt).toLocaleTimeString('en-IN', { timeStyle: 'short' }) : '—'}
        </span>
      </div>

      {log.length === 0 ? (
        <div className="text-sm text-muted-foreground p-8 text-center border border-dashed rounded-lg">
          <List className="w-6 h-6 mx-auto mb-2 opacity-40" />
          No dispatches recorded yet. Reports will appear here once the scheduler fires.
        </div>
      ) : (
        <div className="border border-border rounded-lg overflow-hidden">
          {/* Header */}
          <div className="grid grid-cols-[1fr_auto_auto_auto] gap-3 px-3 py-2 bg-muted/30 border-b border-border text-xs font-medium text-muted-foreground uppercase tracking-wider">
            <span>Subscription</span>
            <span className="w-24 text-right">Scheduled</span>
            <span className="w-20 text-center">Status</span>
            <span className="w-16 text-right">Render</span>
          </div>

          {/* Rows */}
          <div className="divide-y divide-border">
            {log.map((entry) => {
              const sub = subMap.get(entry.subscriptionId)
              const subLabel = sub
                ? `${REPORT_TYPES.find(r => r.value === sub.reportType)?.label?.split(' — ')[0] ?? sub.reportType} · ${sub.scope}`
                : entry.subscriptionId.slice(0, 8) + '…'
              const groupName = sub?.groupName ?? sub?.targetJid ?? '—'

              return (
                <div
                  key={entry.id}
                  className="grid grid-cols-[1fr_auto_auto_auto] gap-3 px-3 py-2.5 text-xs hover:bg-muted/20 transition-colors"
                >
                  <div className="min-w-0">
                    <div className="font-medium truncate">{subLabel}</div>
                    <div className="text-muted-foreground truncate">{groupName}</div>
                    {entry.reason && (
                      <div className="text-muted-foreground truncate mt-0.5" title={entry.reason}>
                        {entry.reason}
                      </div>
                    )}
                  </div>
                  <div className="w-24 text-right text-muted-foreground self-center">
                    {new Date(entry.scheduledFor).toLocaleString('en-IN', {
                      dateStyle: 'short',
                      timeStyle: 'short',
                    })}
                  </div>
                  <div className="w-20 flex items-center justify-center self-center">
                    <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${statusColor(entry.status)}`}>
                      {statusLabel(entry.status)}
                    </span>
                  </div>
                  <div className="w-16 text-right text-muted-foreground self-center">
                    {entry.renderMs != null ? `${entry.renderMs}ms` : '—'}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
