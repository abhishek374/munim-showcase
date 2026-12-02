import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { CheckCircle2, Send, AlertCircle } from 'lucide-react'
import { BASE } from '../api'

// ── Test message panel (connected) ───────────────────────────────────────────

export function TestMessagePanel() {
  const [state, setState] = useState<'idle' | 'sending' | 'ok' | 'error'>('idle')
  const [msg, setMsg] = useState<string | null>(null)

  async function sendTest() {
    setState('sending')
    setMsg(null)
    try {
      const res = await fetch(`${BASE}/api/whatsapp/send-test-message`, {
        method: 'POST',
        credentials: 'include',
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setState('error')
        setMsg((data as any).error ?? `Failed (${res.status})`)
      } else {
        setState('ok')
        setMsg('Test message delivered — the link works end-to-end.')
      }
    } catch (err) {
      setState('error')
      setMsg(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <div className="space-y-2">
      <Button variant="outline" size="sm" onClick={sendTest} disabled={state === 'sending'} className="gap-2">
        {state === 'sending' ? <><Spinner className="w-3.5 h-3.5" />Sending…</> : <><Send className="w-3.5 h-3.5" />Send test message</>}
      </Button>
      {msg && (
        <div className={`flex items-start gap-2 text-xs p-2 rounded-md ${
          state === 'ok' ? 'text-green-700 bg-green-50' : 'text-destructive bg-destructive/5'
        }`}>
          {state === 'ok' ? <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" /> : <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />}
          <span>{msg}</span>
        </div>
      )}
    </div>
  )
}
