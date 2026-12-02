import type { WAStatus } from '../types'

// ── Status badge ──────────────────────────────────────────────────────────────

export function WAStatusBadge({ status }: { status: WAStatus['status'] }) {
  const map: Record<WAStatus['status'], { dot: string; label: string }> = {
    connecting:   { dot: "bg-amber-400 animate-pulse", label: "Connecting…" },
    qr:           { dot: "bg-amber-400 animate-pulse", label: "QR Ready — scan to connect" },
    connected:    { dot: "bg-emerald-500",              label: "Connected" },
    disconnected: { dot: "bg-red-500",                  label: "Disconnected" },
  }
  const { dot, label } = map[status]
  return (
    <div className="flex items-center gap-2 text-sm text-muted-foreground">
      <span className={`inline-block w-2 h-2 rounded-full ${dot}`} />
      <span>{label}</span>
    </div>
  )
}
