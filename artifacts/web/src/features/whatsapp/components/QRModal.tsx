import { useState, useEffect, useRef } from 'react'
import { motion } from 'framer-motion'
import { X, QrCode, Smartphone, Loader2 } from 'lucide-react'
import { BASE } from '../api'

// ── Pairing countdown hook ────────────────────────────────────────────────────

function useSecondsLeft(expiresAt: string | null): number {
  const [secs, setSecs] = useState<number>(0)
  useEffect(() => {
    if (!expiresAt) { setSecs(0); return }
    const tick = () => {
      const diff = Math.max(0, Math.round((new Date(expiresAt).getTime() - Date.now()) / 1000))
      setSecs(diff)
    }
    tick()
    const id = setInterval(tick, 1000)
    return () => clearInterval(id)
  }, [expiresAt])
  return secs
}

// ── QR + Phone pairing modal ──────────────────────────────────────────────────

export function QRModal({ qr, onClose }: { qr: string; onClose: () => void }) {
  const [tab, setTab] = useState<"qr" | "phone">("qr")
  const [phone, setPhone] = useState("")
  const [code, setCode] = useState<string | null>(null)
  const [expiresAt, setExpiresAt] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const secsLeft = useSecondsLeft(expiresAt)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (tab === "phone") inputRef.current?.focus()
  }, [tab])

  async function requestCode(e: React.FormEvent) {
    e.preventDefault()
    setLoading(true)
    setError("")
    setCode(null)
    setExpiresAt(null)
    try {
      const r = await fetch(`${BASE}/api/whatsapp/request-pairing-code`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ phone: phone.replace(/\D/g, "") }),
      })
      const data = await r.json()
      if (r.ok) {
        setCode(data.code)
        setExpiresAt(data.expiresAt ?? null)
      } else {
        setError(data.error ?? "Failed to get pairing code")
      }
    } catch {
      setError("Network error — please try again")
    } finally {
      setLoading(false)
    }
  }

  const codeExpired = expiresAt !== null && secsLeft === 0

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm">
      <motion.div
        initial={{ opacity: 0, scale: 0.95 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 0.95 }}
        className="bg-background rounded-2xl shadow-2xl p-8 max-w-sm w-full mx-4 relative"
      >
        <button
          onClick={onClose}
          className="absolute top-4 right-4 p-1 rounded-full hover:bg-muted transition-colors"
        >
          <X className="w-4 h-4 text-muted-foreground" />
        </button>

        {/* Brand icon */}
        <div className="flex justify-center mb-4">
          <div className="w-9 h-9 rounded-full bg-[#25D366] flex items-center justify-center">
            <span className="text-white font-bold text-sm">G</span>
          </div>
        </div>

        {/* Tab switcher */}
        <div className="flex gap-1 bg-muted rounded-lg p-1 mb-5">
          <button
            onClick={() => setTab("qr")}
            className={`flex-1 flex items-center justify-center gap-1.5 text-xs py-1.5 rounded-md font-medium transition-colors ${
              tab === "qr"
                ? "bg-background text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <QrCode className="w-3.5 h-3.5" />
            Scan QR
          </button>
          <button
            onClick={() => setTab("phone")}
            className={`flex-1 flex items-center justify-center gap-1.5 text-xs py-1.5 rounded-md font-medium transition-colors ${
              tab === "phone"
                ? "bg-background text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <Smartphone className="w-3.5 h-3.5" />
            Phone number
          </button>
        </div>

        {tab === "qr" && (
          <div className="flex flex-col items-center gap-4">
            <div className="text-center">
              <h3 className="font-semibold text-base">Scan with WhatsApp</h3>
              <p className="text-sm text-muted-foreground mt-1">
                Open WhatsApp → Settings → Linked Devices → Link a Device
              </p>
            </div>
            <div className="p-3 bg-white rounded-xl shadow-sm">
              <img src={qr} alt="WhatsApp QR code" className="w-52 h-52" />
            </div>
            <p className="text-xs text-muted-foreground text-center">
              Once scanned, this panel will update automatically
            </p>
            <button
              onClick={() => setTab("phone")}
              className="text-xs text-[#25D366] hover:underline font-medium"
            >
              QR won't scan? Try phone number instead →
            </button>
          </div>
        )}

        {tab === "phone" && (
          <div className="flex flex-col gap-4">
            <div className="text-center">
              <h3 className="font-semibold text-base">Link with phone number</h3>
              <p className="text-sm text-muted-foreground mt-1">
                WhatsApp → Linked Devices → Link with phone number
              </p>
            </div>

            {!code || codeExpired ? (
              <form onSubmit={requestCode} className="flex flex-col gap-3">
                <div>
                  <label className="text-xs text-muted-foreground mb-1 block">
                    WhatsApp number (with country code)
                  </label>
                  <input
                    ref={inputRef}
                    type="tel"
                    placeholder="e.g. 919876543210"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    className="w-full rounded-lg border border-border bg-muted px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#25D366]/40"
                  />
                  <p className="text-xs text-muted-foreground mt-1">
                    Digits only, no spaces or dashes. Include country code (91 for India).
                  </p>
                </div>
                {codeExpired && (
                  <p className="text-xs text-amber-600 font-medium">Code expired — request a new one.</p>
                )}
                {error && <p className="text-xs text-destructive">{error}</p>}
                <button
                  type="submit"
                  disabled={loading || phone.replace(/\D/g, "").length < 7}
                  className="w-full py-2 rounded-lg bg-[#25D366] text-white text-sm font-semibold hover:bg-[#1fba57] transition-colors disabled:opacity-60 disabled:cursor-not-allowed flex items-center justify-center gap-2"
                >
                  {loading && <Loader2 className="w-4 h-4 animate-spin" />}
                  {loading ? "Requesting…" : "Get pairing code"}
                </button>
              </form>
            ) : (
              <div className="flex flex-col items-center gap-3">
                <p className="text-sm text-center text-muted-foreground">
                  Enter this code in WhatsApp under<br />
                  <span className="font-medium text-foreground">Linked Devices → Link with phone number</span>
                </p>
                <div className="bg-muted rounded-xl px-6 py-4 text-center w-full">
                  <span className="font-mono text-3xl font-bold tracking-[0.25em] text-foreground select-all">
                    {code}
                  </span>
                </div>
                <div className="flex items-center gap-1.5 text-xs">
                  {secsLeft > 0 ? (
                    <>
                      <span className="inline-block w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse" />
                      <span className="text-muted-foreground">
                        Expires in <span className="font-medium text-foreground tabular-nums">{secsLeft}s</span>
                      </span>
                    </>
                  ) : (
                    <span className="text-destructive font-medium">Code expired</span>
                  )}
                </div>
                <button
                  onClick={() => { setCode(null); setExpiresAt(null); setError("") }}
                  className="text-xs text-[#25D366] hover:underline font-medium"
                >
                  Request a new code
                </button>
                <p className="text-xs text-muted-foreground text-center">
                  This panel will update automatically once linked
                </p>
              </div>
            )}
          </div>
        )}
      </motion.div>
    </div>
  )
}
