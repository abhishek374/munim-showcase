import { useState, useEffect, useRef } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { WAStatus } from '../types'
import { fetchWAStatus } from '../api'

// While linking is in flight ('qr' / 'connecting') poll fast so the flip to
// "connected" feels instant; otherwise fall back to the relaxed interval.
const FAST_POLL_MS = 1000
const SLOW_POLL_MS = 3000
// Baileys briefly drops the socket right after a successful scan before
// reconnecting as "connected". Suppress that transient "disconnected" flash
// for this long after leaving 'qr'/'connecting'.
const RECONNECT_GRACE_MS = 12_000

/**
 * Polls /api/whatsapp/status with adaptive intervals, masking the transient
 * post-scan "disconnected" flash as "connecting" during a grace window.
 */
export function useWAStatus() {
  const prevStatusRef = useRef<WAStatus['status'] | null>(null)
  const graceUntilRef = useRef(0)
  // Ticker so the grace window can expire visually even if no new data arrives
  const [, forceTick] = useState(0)

  const { data: raw, error, isLoading } = useQuery({
    queryKey: ['wa-status'],
    queryFn: fetchWAStatus,
    refetchInterval: (query) => {
      const s = query.state.data?.status
      const linking = s === 'qr' || s === 'connecting'
      const inGrace = Date.now() < graceUntilRef.current
      return linking || inGrace ? FAST_POLL_MS : SLOW_POLL_MS
    },
  })

  // Derive the displayed status, masking the post-scan "disconnected" flash
  // as "connecting" during the grace window.
  let status = raw
  if (raw) {
    const prev = prevStatusRef.current
    if (raw.status === 'disconnected' && (prev === 'qr' || prev === 'connecting')) {
      graceUntilRef.current = Date.now() + RECONNECT_GRACE_MS
    } else if (raw.status !== 'disconnected') {
      graceUntilRef.current = 0
    }
    if (raw.status === 'disconnected' && Date.now() < graceUntilRef.current) {
      status = { ...raw, status: 'connecting' }
    }
    prevStatusRef.current = raw.status
  }

  // When masking, re-render once the grace window lapses so a genuine
  // disconnect eventually shows through even without fresh data.
  useEffect(() => {
    if (!raw || raw.status !== 'disconnected') return
    const remaining = graceUntilRef.current - Date.now()
    if (remaining <= 0) return
    const id = setTimeout(() => forceTick((n) => n + 1), remaining + 50)
    return () => clearTimeout(id)
  }, [raw])

  return { status, error, isLoading }
}
