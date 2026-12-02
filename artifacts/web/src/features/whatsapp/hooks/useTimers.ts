import { useState, useEffect } from 'react'

/** Countdown string until `expiresAt` (ISO string). Returns null if past. */
export function useCountdown(expiresAt: string | undefined): string | null {
  const [remaining, setRemaining] = useState<string | null>(null)
  useEffect(() => {
    if (!expiresAt) { setRemaining(null); return }
    function tick() {
      const ms = new Date(expiresAt!).getTime() - Date.now()
      if (ms <= 0) { setRemaining('Expired'); return }
      const s = Math.ceil(ms / 1000)
      setRemaining(`${s}s`)
    }
    tick()
    const id = setInterval(tick, 500)
    return () => clearInterval(id)
  }, [expiresAt])
  return remaining
}

/** Age string since `since` (ISO string). */
export function useAge(since: string | undefined): string | null {
  const [age, setAge] = useState<string | null>(null)
  useEffect(() => {
    if (!since) { setAge(null); return }
    function tick() {
      const s = Math.floor((Date.now() - new Date(since!).getTime()) / 1000)
      if (s < 60) setAge(`${s}s ago`)
      else setAge(`${Math.floor(s / 60)}m ago`)
    }
    tick()
    const id = setInterval(tick, 1000)
    return () => clearInterval(id)
  }, [since])
  return age
}
