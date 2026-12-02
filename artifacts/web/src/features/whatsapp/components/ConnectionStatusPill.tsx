import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
import { Separator } from '@/components/ui/separator'
import { Spinner } from '@/components/ui/spinner'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import { CheckCircle2, AlertCircle, ShieldAlert, RotateCcw } from 'lucide-react'
import { BASE } from '../api'
import { useWAStatus } from '../hooks/useWAStatus'
import { StatusDot } from './StatusDot'
import { LinkDevicePanel } from './LinkDevicePanel'
import { TestMessagePanel } from './TestMessagePanel'

const STATUS_LABELS: Record<string, string> = {
  connected: 'Connected',
  qr: 'Scan QR',
  connecting: 'Connecting…',
  disconnected: 'Disconnected',
}

/**
 * Collapsed connection diagnostics — a compact status pill that opens a
 * drawer with the full QR / pairing / reset / test-message surface.
 * Replaces the always-open ConnectionDiagnosticsPanel as the primary surface.
 */
export function ConnectionStatusPill() {
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [resetMsg, setResetMsg] = useState<string | null>(null)
  const [resetError, setResetError] = useState<string | null>(null)
  const [resetting, setResetting] = useState(false)

  const { status, error, isLoading } = useWAStatus()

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

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        className="flex items-center gap-2 px-3 py-1.5 rounded-full border border-border text-xs text-muted-foreground hover:text-foreground hover:border-primary/40 transition-colors"
        aria-label="WhatsApp connection status"
      >
        {isLoading || !status ? (
          <Spinner className="w-3 h-3" />
        ) : (
          <StatusDot status={status.status} />
        )}
        <span className="font-medium">
          WhatsApp{status ? ` · ${STATUS_LABELS[status.status] ?? status.status}` : ''}
        </span>
      </button>

      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="right" className="w-full sm:max-w-md overflow-y-auto">
          <SheetHeader>
            <SheetTitle className="flex items-center gap-2">
              {status && <StatusDot status={status.status} />}
              WhatsApp Connection
            </SheetTitle>
            <SheetDescription>
              Link status, pairing, and diagnostics for the delivery bot.
            </SheetDescription>
          </SheetHeader>

          <div className="mt-4 space-y-4">
            {error != null && !isLoading && (
              <div className="flex items-start gap-2 text-destructive text-xs p-3 bg-destructive/5 rounded-md">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>Could not reach API: {error instanceof Error ? error.message : String(error)}</span>
              </div>
            )}

            {status && (
              <>
                {/* Status detail */}
                <div className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
                  <span className="text-muted-foreground">Connection</span>
                  <span className="font-medium">{STATUS_LABELS[status.status] ?? status.status}</span>

                  {status.connectedNumber && (
                    <>
                      <span className="text-muted-foreground">Phone</span>
                      <span className="font-medium font-mono">{status.connectedNumber}</span>
                    </>
                  )}

                  <span className="text-muted-foreground">Reconnect attempts</span>
                  <span className={`font-medium ${status.reconnectAttempts > 0 ? 'text-amber-600' : 'text-muted-foreground'}`}>
                    {status.reconnectAttempts === 0 ? 'None' : status.reconnectAttempts}
                  </span>

                  <span className="text-muted-foreground">Stored credentials</span>
                  <span className={`font-medium flex items-center gap-1 ${status.hasStoredCredentials ? 'text-blue-500' : 'text-muted-foreground'}`}>
                    {status.hasStoredCredentials ? (
                      <><ShieldAlert className="w-3 h-3" /> Present</>
                    ) : 'None'}
                  </span>

                  {status.lastDisconnectReason && (
                    <>
                      <span className="text-muted-foreground">Last disconnect</span>
                      <span className="font-medium text-amber-600 truncate" title={status.lastDisconnectReason}>
                        {status.lastDisconnectReason}
                      </span>
                    </>
                  )}
                </div>

                {/* Link device — QR / pairing code (only when not connected) */}
                {status.status !== 'connected' && <LinkDevicePanel status={status} />}

                {/* Test message (only when connected) */}
                {status.status === 'connected' && (
                  <div className="rounded-md border border-border p-3 space-y-2">
                    <p className="text-xs font-medium">Verify the link</p>
                    <p className="text-xs text-muted-foreground">
                      Sends a short test message to the configured test recipient.
                    </p>
                    <TestMessagePanel />
                  </div>
                )}

                {/* Reset pairing */}
                <Separator />
                <div className="space-y-2">
                  <p className="text-xs text-muted-foreground">
                    If pairing keeps failing, stored credentials may be interfering.
                    Reset clears all auth files and forces a fresh QR.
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
                    <div className="flex items-center gap-2 text-green-600 text-xs p-2 bg-green-500/10 rounded-md">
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
              </>
            )}
          </div>
        </SheetContent>
      </Sheet>
    </>
  )
}
