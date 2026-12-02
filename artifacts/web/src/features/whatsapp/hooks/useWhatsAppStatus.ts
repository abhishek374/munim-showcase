import { useState, useEffect, useCallback } from 'react'
import { BASE } from '../api'
import type { WAStatus } from '../types'

export interface WAState {
  status: WAStatus['status']
  qr?: string
  connectedNumber?: string
}

// ── useWhatsAppStatus — polls the status endpoint every 3 s ──────────────────
export function useWhatsAppStatus(enabled: boolean) {
  const [state, setState] = useState<WAState>({ status: "connecting" })

  const poll = useCallback(async () => {
    try {
      const r = await fetch(`${BASE}/api/whatsapp/status`, { credentials: "include" })
      if (r.ok) {
        const data = await r.json()
        setState(data)
      }
    } catch {
      // silently ignore network errors during polling
    }
  }, [])

  useEffect(() => {
    if (!enabled) return
    poll()
    const id = setInterval(poll, 3000)
    return () => clearInterval(id)
  }, [enabled, poll])

  return { state, refetch: poll }
}
