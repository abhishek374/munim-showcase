import { useQuery } from '@tanstack/react-query'
import { fetchDeliveryLog } from '../api'
import { statusColor, statusLabel } from '../constants'

// ── Delivery log for a subscription ──────────────────────────────────────────

export function DeliveryLogPanel({ subscriptionId }: { subscriptionId: string }) {
  const { data: log = [], isLoading } = useQuery({
    queryKey: ['delivery-log', subscriptionId],
    queryFn: () => fetchDeliveryLog(subscriptionId),
  })

  if (isLoading) return <div className="text-xs text-muted-foreground">Loading…</div>
  if (log.length === 0) return <div className="text-xs text-muted-foreground italic">No deliveries yet.</div>

  return (
    <div className="space-y-1.5">
      {log.map((entry) => (
        <div
          key={entry.id}
          className="flex items-center justify-between text-xs p-2 rounded-md bg-muted/30"
        >
          <div className="flex items-center gap-2">
            <span className={`font-medium px-1.5 py-0.5 rounded text-xs ${statusColor(entry.status)}`}>
              {statusLabel(entry.status)}
            </span>
            {entry.reason && (
              <span className="text-muted-foreground truncate max-w-32" title={entry.reason}>
                — {entry.reason}
              </span>
            )}
          </div>
          <div className="flex items-center gap-3 text-muted-foreground shrink-0">
            {entry.renderMs != null && <span>{entry.renderMs}ms</span>}
            <span>
              {new Date(entry.scheduledFor).toLocaleString('en-IN', {
                dateStyle: 'short',
                timeStyle: 'short',
              })}
            </span>
          </div>
        </div>
      ))}
    </div>
  )
}
