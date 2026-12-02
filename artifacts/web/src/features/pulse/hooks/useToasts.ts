import { useState, useCallback } from "react"

// ── Simple inline toast ───────────────────────────────────────────────────────

export interface Toast {
  id: number
  message: string
  kind: "success" | "error"
}

let _toastId = 0
export function useToasts() {
  const [toasts, setToasts] = useState<Toast[]>([])
  const add = useCallback((message: string, kind: "success" | "error") => {
    const id = ++_toastId
    setToasts((t) => [...t, { id, message, kind }])
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4000)
  }, [])
  const remove = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), [])
  return { toasts, add, remove }
}
