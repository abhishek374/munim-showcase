import { useState, useEffect } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Separator } from '@/components/ui/separator'
import { Spinner } from '@/components/ui/spinner'
import { CheckCircle2, AlertCircle, Wifi, ShieldAlert, RotateCcw } from 'lucide-react'
import type { WAStatus } from '../types'
import { BASE } from '../api'
import { useWAStatus } from '../hooks/useWAStatus'
import { StatusDot } from './StatusDot'
import { LinkDevicePanel } from './LinkDevicePanel'
import { TestMessagePanel } from './TestMessagePanel'

// ── Connection diagnostics panel ──────────────────────────────────────────────

export function ConnectionDiagnosticsPanel({ onStatusChange }: { onStatusChange?: (s: WAStatus) => void }) {
  const queryClient = useQueryClient()
  const [resetMsg, setResetMsg] = useState<string | null>(null)
  const [resetError, setResetError] = useState<string | null>(null)
  const [resetting, setResetting] = useState(false)

  const { status, error, isLoading } = useWAStatus()

  useEffect(() => {
    if (status) onStatusChange?.(status)
  }, [status, onStatusChange])

  async function handleReset() {
    setResetting(true)
    setResetMsg(null)
    setResetError(null)
    try {
      const res = await fetch(`${BASE}/api/whatsapp/reset-pairing`, {
        method: 'POST',
        credentials: 'include',
      })
      const data = await res.json()
      if (!res.ok) {
        setResetError(data.error ?? 'Reset failed')
      } else {
        setResetMsg(data.message ?? 'Auth cleared — a new QR will appear shortly')
        queryClient.invalidateQueries({ queryKey: ['wa-status'] })
        queryClient.invalidateQueries({ queryKey: ['whatsapp-groups'] })
      }
    } catch (err) {
      setResetError(err instanceof Error ? err.message : String(err))
    } finally {
      setResetting(false)
    }
  }

  const statusLabels: Record<string, string> = {
    connected: 'Connected',
    qr: 'Waiting for QR scan',
    connecting: 'Connecting…',
    disconnected: 'Disconnected',
  }

  return (
    <Card className="mb-6">
      <CardHeader className="pb-3">
        <div className="flex items-center gap-2">
          <Wifi className="w-4 h-4 text-muted-foreground" />
          <CardTitle className="text-sm">Connection Diagnostics</CardTitle>
        </div>
        <CardDescription className="text-xs">
          Live status — refreshes every second while linking, every 3 seconds otherwise. Use &ldquo;Reset Pairing&rdquo; to clear stale credentials and force a fresh QR.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {isLoading && (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner className="w-4 h-4" />
            <span>Fetching status…</span>
          </div>
        )}

        {error && !isLoading && (
          <div className="flex items-start gap-2 text-destructive text-xs p-3 bg-destructive/5 rounded-md">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>Could not reach API: {error instanceof Error ? error.message : String(error)}</span>
          </div>
        )}

        {status && (
          <div className="space-y-3">
            {/* Status row */}
            <div className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
              <div className="flex items-center gap-2">
                <StatusDot status={status.status} />
                <span className="text-muted-foreground">Connection</span>
              </div>
              <span className="font-medium">{statusLabels[status.status] ?? status.status}</span>

              {status.connectedNumber && (
                <>
                  <span className="text-muted-foreground pl-4">Phone</span>
                  <span className="font-medium font-mono">{status.connectedNumber}</span>
                </>
              )}

              <span className="text-muted-foreground pl-4">Reconnect attempts</span>
              <span className={`font-medium ${status.reconnectAttempts > 0 ? 'text-amber-600' : 'text-muted-foreground'}`}>
                {status.reconnectAttempts === 0 ? 'None' : status.reconnectAttempts}
              </span>

              <span className="text-muted-foreground pl-4">Stored credentials</span>
              <span className={`font-medium flex items-center gap-1 ${status.hasStoredCredentials ? 'text-blue-600' : 'text-muted-foreground'}`}>
                {status.hasStoredCredentials ? (
                  <><ShieldAlert className="w-3 h-3" /> Present (may interfere with fresh pairing)</>
                ) : 'None'}
              </span>

              {status.lastDisconnectReason && (
                <>
                  <span className="text-muted-foreground pl-4">Last disconnect reason</span>
                  <span className="font-medium text-amber-700 truncate" title={status.lastDisconnectReason}>
                    {status.lastDisconnectReason}
                  </span>
                </>
              )}
            </div>

            {/* Link device — QR / pairing code (only when not connected) */}
            {status.status !== 'connected' && <LinkDevicePanel status={status} />}

            {/* Test message — verify the link end-to-end (only when connected) */}
            {status.status === 'connected' && (
              <div className="rounded-md border border-border p-3 space-y-2">
                <p className="text-xs font-medium">Verify the link</p>
                <p className="text-xs text-muted-foreground">
                  Sends a short test message to the configured test recipient to confirm the linked device can send.
                </p>
                <TestMessagePanel />
              </div>
            )}

            {/* Reset pairing */}
            <Separator />
            <div className="space-y-2">
              <p className="text-xs text-muted-foreground">
                If pairing keeps failing, stored credentials may be interfering. Reset clears all auth files and forces a fresh QR.
              </p>
              <Button
                variant="outline"
                size="sm"
                onClick={handleReset}
                disabled={resetting}
                className="gap-2 text-destructive border-destructive/30 hover:bg-destructive/5"
              >
                {resetting ? (
                  <><Spinner className="w-3.5 h-3.5" />Resetting…</>
                ) : (
                  <><RotateCcw className="w-3.5 h-3.5" />Reset Pairing</>
                )}
              </Button>

              {resetMsg && (
                <div className="flex items-center gap-2 text-green-700 text-xs p-2 bg-green-50 rounded-md">
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  <span>{resetMsg}</span>
                </div>
              )}
              {resetError && (
                <div className="flex items-start gap-2 text-destructive text-xs p-2 bg-destructive/5 rounded-md">
                  <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  <span>{resetError}</span>
                </div>
              )}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
