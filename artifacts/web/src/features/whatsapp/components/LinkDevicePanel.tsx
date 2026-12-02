import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { CheckCircle2, Clock, AlertCircle, QrCode, Smartphone } from 'lucide-react'
import type { WAStatus } from '../types'
import { BASE } from '../api'
import { useCountdown } from '../hooks/useTimers'

// ── Link device panel (QR / pairing code) ────────────────────────────────────

export function LinkDevicePanel({ status }: { status: WAStatus }) {
  const queryClient = useQueryClient()
  const [mode, setMode] = useState<'qr' | 'code'>('qr')
  const [phone, setPhone] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [info, setInfo] = useState<string | null>(null)

  const qrCountdown = useCountdown(status.qrReceivedAt
    ? new Date(new Date(status.qrReceivedAt).getTime() + 20_000).toISOString()
    : undefined)
  const codeCountdown = useCountdown(status.pairingCodeExpiresAt)

  async function post(path: string, body?: object) {
    setBusy(true)
    setError(null)
    setInfo(null)
    try {
      const res = await fetch(`${BASE}/api/whatsapp/${path}`, {
        method: 'POST',
        credentials: 'include',
        ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError((data as any).error ?? `Request failed (${res.status})`)
      } else {
        setInfo((data as any).message ?? ((data as any).code ? `Pairing code issued: ${(data as any).code}` : 'OK'))
      }
      queryClient.invalidateQueries({ queryKey: ['wa-status'] })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="rounded-md border border-border p-3 space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-xs font-medium">Link this WhatsApp account</p>
        {/* Mode toggle — the two flows never run simultaneously */}
        <div className="flex rounded-md border border-border overflow-hidden">
          <button
            type="button"
            onClick={() => { setMode('qr'); setError(null); setInfo(null) }}
            className={`px-3 py-1.5 text-xs flex items-center gap-1.5 transition-colors ${
              mode === 'qr' ? 'bg-primary text-primary-foreground' : 'hover:bg-muted/40'
            }`}
          >
            <QrCode className="w-3.5 h-3.5" /> Scan QR
          </button>
          <button
            type="button"
            onClick={() => { setMode('code'); setError(null); setInfo(null) }}
            className={`px-3 py-1.5 text-xs flex items-center gap-1.5 transition-colors ${
              mode === 'code' ? 'bg-primary text-primary-foreground' : 'hover:bg-muted/40'
            }`}
          >
            <Smartphone className="w-3.5 h-3.5" /> Enter pairing code
          </button>
        </div>
      </div>

      {mode === 'qr' && (
        <div className="space-y-2">
          {status.qr ? (
            <div className="flex flex-col items-center gap-2 py-2">
              <img
                src={status.qr}
                alt="WhatsApp linking QR code"
                className="w-56 h-56 rounded-md border border-border bg-white"
              />
              <p className="text-xs text-muted-foreground">
                Refreshes {qrCountdown && qrCountdown !== 'Expired' ? `in ${qrCountdown}` : 'shortly'} — a new code appears automatically.
              </p>
              <p className="text-xs text-muted-foreground text-center max-w-sm">
                On your phone: WhatsApp → Settings → Linked Devices → Link a Device, then scan this code.
              </p>
            </div>
          ) : (
            <div className="space-y-2">
              {status.qrExpired && (
                <div className="flex items-start gap-2 text-amber-800 text-xs p-2.5 bg-amber-50 border border-amber-200 rounded-md">
                  <Clock className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  <span>QR expired after going unscanned — click Show QR code to try again.</span>
                </div>
              )}
              <p className="text-xs text-muted-foreground">
                QR scanning is more reliable than pairing codes when linking keeps failing. Start the QR flow, then scan with your phone.
              </p>
              <Button size="sm" onClick={() => post('start-qr')} disabled={busy} className="gap-2">
                {busy ? <><Spinner className="w-3.5 h-3.5" />Starting…</> : <><QrCode className="w-3.5 h-3.5" />Show QR code</>}
              </Button>
            </div>
          )}
        </div>
      )}

      {mode === 'code' && (
        <div className="space-y-2">
          {status.pairingCode ? (
            <div className="rounded-md border border-blue-200 bg-blue-50 p-3 text-xs space-y-1">
              <div className="flex items-baseline gap-3">
                <span className="font-mono font-bold text-blue-900 text-lg tracking-widest">{status.pairingCode}</span>
                <span className={`${codeCountdown === 'Expired' ? 'text-red-600' : 'text-blue-700'}`}>
                  {codeCountdown === 'Expired' ? 'Expired — request a new code' : `expires in ${codeCountdown ?? '—'}`}
                </span>
              </div>
              <p className="text-blue-700">WhatsApp → Settings → Linked Devices → Link a Device → Link with phone number.</p>
            </div>
          ) : (
            <>
              <p className="text-xs text-muted-foreground">
                Enter the WhatsApp number to link (digits with country code, e.g. 9198765…). Note: requesting a code cancels any QR in progress.
              </p>
              <div className="flex gap-2">
                <Input
                  className="h-8 text-xs font-mono max-w-56"
                  placeholder="919876543210"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                />
                <Button
                  size="sm"
                  onClick={() => post('request-pairing-code', { phone })}
                  disabled={busy || phone.replace(/\D/g, '').length < 7}
                  className="gap-2"
                >
                  {busy ? <><Spinner className="w-3.5 h-3.5" />Requesting…</> : 'Get pairing code'}
                </Button>
              </div>
            </>
          )}
        </div>
      )}

      {info && (
        <div className="flex items-center gap-2 text-green-700 text-xs p-2 bg-green-50 rounded-md">
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
          <span>{info}</span>
        </div>
      )}
      {error && (
        <div className="flex items-start gap-2 text-destructive text-xs p-2 bg-destructive/5 rounded-md">
          <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}
    </div>
  )
}
