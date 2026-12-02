import { useQuery } from "@tanstack/react-query"
import { AlertCircle, ArrowRight, MessageCircle } from "lucide-react"
import * as React from "react"
import { toast } from "sonner"
import { useAuth } from "@/features/auth"
import { DEMO_BRAND, DOOR_URL } from "../config"

/**
 * The visitor demo's chrome inside the full app (a guest session from /demo/enter, API
 * features/demo/guest.ts). The server is the guard — it refuses every write a guest sends — so
 * everything here is signal: the "Demo · sample data" banner, a toast when a write is refused, and
 * "coming soon" in place of the WhatsApp screens.
 */

export interface DemoGuestInfo {
  expiresAt: string
  askEnabled: boolean
  questionsPerDay: number
  questionsLeft?: number | null
  contactUrl: string
}

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "")

/**
 * "Ask Abhishek for your own store": the server's DEMO_CONTACT_URL (the website's check-up form,
 * founder 5-Oct), else the same form from config. Same tab, like the rest of the demo.
 */
function contactOf(guest: DemoGuestInfo | null | undefined, fromServer?: string | null): string {
  return fromServer || guest?.contactUrl || DOOR_URL
}

/** The guest part of the signed-in session, or null for every real user. */
export function useDemoGuest(): DemoGuestInfo | null {
  return useAuth().user?.guest ?? null
}

/** The guest's live question count, kept fresh (Ask invalidates ["demo-guest"] after each answer). */
function useQuestionsLeft(enabled: boolean): number | null {
  const q = useQuery({
    queryKey: ["demo-guest"],
    enabled,
    queryFn: async () => {
      const r = await fetch(`${BASE}/api/auth/me`, { credentials: "include" })
      if (!r.ok) return null
      const body = (await r.json()) as { guest?: DemoGuestInfo }
      return body.guest?.questionsLeft ?? null
    },
    staleTime: 15_000,
  })
  return q.data ?? null
}

const READ_ONLY_CODES = new Set(["demo_read_only"])
let installed = false

/**
 * One fetch wrapper for the guest's visit: a write the server refused as a demo write shows the
 * demo message (the screens' own error copy would read "Failed to save"), and an ended visit goes
 * back to the public demo page instead of a sign-in form.
 */
function installGuestFetchGuard(contactUrl: string): void {
  if (installed || typeof window === "undefined") return
  installed = true
  const original = window.fetch.bind(window)
  let lastToast = 0
  window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const res = await original(input, init)
    if ((res.status === 403 || res.status === 401) && (res.headers.get("content-type") ?? "").includes("application/json")) {
      const body = (await res.clone().json().catch(() => null)) as { code?: string; error?: string } | null
      if (body?.code === "demo_expired") {
        window.location.assign(`${BASE}/demo`)
      } else if (body?.code && READ_ONLY_CODES.has(body.code) && Date.now() - lastToast > 2500) {
        lastToast = Date.now()
        // After the screen's own failure toast ("Couldn't save — try again"), which this replaces.
        window.setTimeout(() => {
          toast.dismiss()
          toast(body.error ?? "This is a demo — sign up to use it on your store.", {
            action: { label: "Get your own", onClick: () => window.location.assign(contactUrl) },
          })
        }, 350)
      }
    }
    return res
  }) as typeof window.fetch
}

/** "Demo · sample data" — on every page of a guest's visit. Renders nothing for real users. */
export function DemoGuestBanner() {
  const guest = useDemoGuest()
  const left = useQuestionsLeft(Boolean(guest?.askEnabled))
  React.useEffect(() => {
    if (guest) installGuestFetchGuard(contactOf(guest))
  }, [guest])
  if (!guest) return null
  const questions = guest.askEnabled
    ? `${left ?? guest.questionsLeft ?? guest.questionsPerDay} of ${guest.questionsPerDay} live questions left today`
    : "saved answers only"
  return (
    <div
      className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 md:px-8 py-1.5 border-b text-[12.5px]"
      style={{ borderColor: "var(--rule)", background: "color-mix(in srgb, var(--warn) 9%, var(--bg))" }}
      data-no-print
      role="status"
    >
      <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold" style={{ color: "var(--warn)", background: "color-mix(in srgb, var(--warn) 14%, transparent)" }}>
        <AlertCircle className="w-3.5 h-3.5" />
        Demo · sample data
      </span>
      <span style={{ color: "var(--mut)" }}>
        {DEMO_BRAND} is a sample store. Read-only; {questions}.
      </span>
      <a
        href={contactOf(guest)}
        className="ml-auto inline-flex items-center gap-1.5 rounded-[8px] px-2.5 py-1 font-medium"
        style={{ background: "var(--acc)", color: "#fff" }}
      >
        <MessageCircle className="w-3.5 h-3.5" />
        Get your own store's board
      </a>
    </div>
  )
}

/** In place of a WhatsApp screen (connection, channels, delivery log) for a guest. */
export function DemoComingSoon({ what }: { what: string }) {
  const guest = useDemoGuest()
  return (
    <div className="max-w-[640px] mx-auto px-4 md:px-8 py-12">
      <div className="rounded-[12px] border p-5" style={{ borderColor: "var(--rule)" }}>
        <div className="text-[11px] font-semibold uppercase tracking-wide" style={{ color: "var(--warn)" }}>Coming soon in the demo</div>
        <h1 className="mt-1 text-[18px] font-semibold">{what}</h1>
        <p className="mt-2 text-[13px]" style={{ color: "var(--mut)" }}>
          On your own store, Munim sends each pulse to WhatsApp every morning, to the people and groups you choose.
          The demo sends nothing, so this screen is not part of it yet.
        </p>
        <a href={contactOf(guest)} className="mt-4 inline-flex items-center gap-1.5 text-[13px] font-medium" style={{ color: "var(--acc)" }}>
          Ask Abhishek for your own store <ArrowRight className="w-3.5 h-3.5" />
        </a>
      </div>
    </div>
  )
}

/** A route's page, or "coming soon" for a guest. */
export function guestComingSoon<P extends object>(Page: React.ComponentType<P>, what: string): React.ComponentType<P> {
  function Gated(props: P) {
    return useDemoGuest() ? <DemoComingSoon what={what} /> : <Page {...props} />
  }
  Gated.displayName = `GuestComingSoon(${Page.displayName ?? Page.name ?? "Page"})`
  return Gated
}

// The saved-answers agent, loaded only when a guest's live Ask is off (keeps Ask out of the entry chunk).
const SavedAnswers = React.lazy(() => import("./DemoAgent").then((m) => ({ default: m.DemoAgent })))

export const DEMO_ASK_PAUSED_MESSAGE = "Live questions are off in the demo today. Pick a saved sample question below to see its answer."

/**
 * Ask for a guest while live questions are off (DEMO_ASK=off, founder 5-Oct): the saved sample
 * questions with their answers replayed (the public demo's agent, no LLM call), and the check-up
 * form. Never an error screen, and nothing to send.
 */
export function DemoAskPaused() {
  const guest = useDemoGuest()
  return (
    <div className="max-w-[860px] mx-auto px-4 md:px-8 py-6">
      <div className="rounded-[12px] border px-4 py-3 mb-4" style={{ borderColor: "color-mix(in srgb, var(--warn) 40%, transparent)", background: "color-mix(in srgb, var(--warn) 7%, transparent)" }}>
        <div className="text-[13px] font-medium">{DEMO_ASK_PAUSED_MESSAGE}</div>
        <a href={contactOf(guest)} className="mt-2 inline-flex items-center gap-1.5 text-[13px] font-medium" style={{ color: "var(--acc)" }}>
          Ask Abhishek for your own store <ArrowRight className="w-3.5 h-3.5" />
        </a>
      </div>
      <React.Suspense fallback={<div className="text-sm" style={{ color: "var(--mut)" }}>Loading the sample questions…</div>}>
        <SavedAnswers />
      </React.Suspense>
    </div>
  )
}

/** The Ask route: live Ask for everyone, except a guest whose live questions are off. */
export function guestAskPaused<P extends object>(Page: React.ComponentType<P>): React.ComponentType<P> {
  function Gated(props: P) {
    const guest = useDemoGuest()
    return guest && !guest.askEnabled ? <DemoAskPaused /> : <Page {...props} />
  }
  Gated.displayName = `GuestAskPaused(${Page.displayName ?? Page.name ?? "Page"})`
  return Gated
}

/** The demo's saved questions and the check-up form, when live Ask is used up or paused. */
export function DemoAskLimit({
  message,
  sampleQuestions,
  contactUrl,
}: {
  message: string
  sampleQuestions: { id: string; question: string }[]
  contactUrl?: string | null
}) {
  return (
    <div className="my-3.5 rounded-[12px] border px-4 py-3" style={{ borderColor: "color-mix(in srgb, var(--warn) 40%, transparent)", background: "color-mix(in srgb, var(--warn) 7%, transparent)" }}>
      <div className="text-[13px] font-medium">{message}</div>
      {sampleQuestions.length > 0 && (
        <>
          <div className="text-[12px] mt-1.5" style={{ color: "var(--mut)" }}>The saved sample questions still answer, with their thinking replayed:</div>
          <ul className="mt-1 flex flex-wrap gap-1.5">
            {sampleQuestions.slice(0, 6).map((q) => (
              <li key={q.id}>
                <a href={`${BASE}/demo/agent`} className="inline-block rounded-full border px-2.5 py-0.5 text-[12px]" style={{ borderColor: "var(--rule2)" }}>
                  {q.question}
                </a>
              </li>
            ))}
          </ul>
        </>
      )}
      <a
        href={contactOf(null, contactUrl)}
        className="mt-2.5 inline-flex items-center gap-1.5 rounded-[8px] px-2.5 py-1 text-[12.5px] font-medium"
        style={{ background: "var(--acc)", color: "#fff" }}
      >
        <MessageCircle className="w-3.5 h-3.5" />
        Ask Abhishek for your own store
      </a>
    </div>
  )
}

/** /demo/enter in the browser (dev server, or a client-side navigation): hand over to the API's guest entry. */
export function DemoEnterRedirect() {
  React.useEffect(() => {
    window.location.replace(`${BASE}/api/demo/enter`)
  }, [])
  return (
    <div className="min-h-screen flex items-center justify-center text-sm" style={{ color: "var(--mut)" }}>
      Opening the demo…
    </div>
  )
}
