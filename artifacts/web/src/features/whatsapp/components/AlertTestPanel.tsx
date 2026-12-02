import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Spinner } from '@/components/ui/spinner'
import { CheckCircle2, Send, AlertCircle, BellRing } from 'lucide-react'
import { BASE } from '../api'

// ── Alert test panel ──────────────────────────────────────────────────────────

interface TestAlertResult {
  email: { configured: boolean; ok: boolean; error?: string }
  webhook: { configured: boolean; ok: boolean; error?: string }
}

export function AlertTestPanel() {
  const [status, setStatus] = useState<'idle' | 'loading' | 'done' | 'error'>('idle')
  const [result, setResult] = useState<TestAlertResult | null>(null)
  const [fatalError, setFatalError] = useState<string | null>(null)

  async function sendTest() {
    setStatus('loading')
    setResult(null)
    setFatalError(null)
    try {
      const res = await fetch(`${BASE}/api/whatsapp/test-alert`, {
        method: 'POST',
        credentials: 'include',
      })
      const data = await res.json()
      if (res.status === 500) {
        setFatalError(data.error ?? 'Unexpected server error')
        setStatus('error')
      } else {
        setResult(data as TestAlertResult)
        setStatus('done')
      }
    } catch (err) {
      setFatalError(err instanceof Error ? err.message : String(err))
      setStatus('error')
    }
  }

  return (
    <Card className="mb-6">
      <CardHeader className="pb-3">
        <div className="flex items-center gap-2">
          <BellRing className="w-4 h-4 text-muted-foreground" />
          <CardTitle className="text-sm">Disconnect Alert Verification</CardTitle>
        </div>
        <CardDescription className="text-xs">
          Fires a <strong>[TEST]</strong> alert through every configured channel (email &amp; webhook) so you can confirm the pipeline is wired up before a real outage.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <Button
          variant="outline"
          size="sm"
          onClick={sendTest}
          disabled={status === 'loading'}
          className="gap-2"
        >
          {status === 'loading' ? (
            <><Spinner className="w-3.5 h-3.5" />Sending test…</>
          ) : (
            <><Send className="w-3.5 h-3.5" />Send test alert</>
          )}
        </Button>

        {status === 'error' && fatalError && (
          <div className="flex items-start gap-2 text-destructive text-xs p-3 bg-destructive/5 rounded-md">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{fatalError}</span>
          </div>
        )}

        {status === 'done' && result && (
          <div className="space-y-2">
            {/* Email row */}
            <div className={`flex items-start gap-2 text-xs p-3 rounded-md ${
              !result.email.configured
                ? 'bg-muted/40 text-muted-foreground'
                : result.email.ok
                ? 'bg-green-50 text-green-700'
                : 'bg-red-50 text-red-700'
            }`}>
              {result.email.ok ? (
                <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
              ) : (
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              )}
              <div>
                <span className="font-medium">Email — </span>
                {!result.email.configured
                  ? 'Not configured (SMTP_HOST / SMTP_USER / SMTP_PASS / OPS_ALERT_EMAIL missing)'
                  : result.email.ok
                  ? 'Test email delivered successfully'
                  : `Failed: ${result.email.error ?? 'unknown error'}`}
              </div>
            </div>

            {/* Webhook row */}
            <div className={`flex items-start gap-2 text-xs p-3 rounded-md ${
              !result.webhook.configured
                ? 'bg-muted/40 text-muted-foreground'
                : result.webhook.ok
                ? 'bg-green-50 text-green-700'
                : 'bg-red-50 text-red-700'
            }`}>
              {result.webhook.ok ? (
                <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
              ) : (
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              )}
              <div>
                <span className="font-medium">Webhook — </span>
                {!result.webhook.configured
                  ? 'Not configured (OPS_ALERT_WEBHOOK_URL missing)'
                  : result.webhook.ok
                  ? 'Test webhook delivered successfully'
                  : `Failed: ${result.webhook.error ?? 'unknown error'}`}
              </div>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
