/**
 * Config · Channels — senders, promoted channels, and WhatsApp setup.
 *
 * v2 merges three screens into one. WhatsApp Setup is no longer separate, and
 * there is no Subscriptions screen — pulses own "who receives what", so this
 * page is senders plus delivery settings only.
 *
 * Single sender PER PERSON by decision: WhatsApp connections are per-user
 * (each teammate links their own number, isolated from everyone else's) but
 * one person still gets exactly one number, not several — no "+ Add sender"
 * control here; it was a disabled button explaining a feature nobody was
 * about to build. The number IS replaceable: the sender row's settings menu
 * unlinks (reset-pairing works while connected) and reopens the QR/pairing
 * flow, or disconnects outright — for THIS signed-in user's own connection
 * only.
 *
 * PRIMARY/BACKUP SENDER, floated 2026-09-06, is NOT this: it wants one person
 * (the founder) able to link a second number that takes over sends when the
 * first is down — a failover pair, not a second teammate's slot. Nothing
 * here blocks building that later, but it needs real schema work first:
 * whatsapp_connection is one row per user_id today (features/whatsapp/state.ts
 * keys its in-memory instance map the same way), so a backup connection needs
 * a second row per user with a role/priority column, and every send path that
 * currently assumes "the owner's connection" (routes/channels.ts's send-report,
 * SendTileToWhatsApp's send-whatsapp) needs to pick primary-else-backup and
 * retry on failure. Not started.
 *
 * Promoted groups are a first-class section on the page — they were once
 * reachable only by clicking the sender's name, which read as a label, not a
 * door, and the promote flow went undiscovered. The list is built for dozens
 * of groups (table + name filter); the slide-over is just the picker. Every
 * group shown here is either yours (private, the default) or has been marked
 * "Shared with team" — never a teammate's private groups.
 */
import * as React from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { Bell, Lock, Pencil, Plus, Search, Settings, Users } from "lucide-react"
import { toast } from "sonner"
import { Skeleton } from "@/components/ui/skeleton"
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { registerChannel } from "@/features/whatsapp/api"
import { DataTable, Th, Td, Tr } from "@/features/boards/components/BoardChrome"

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "")

interface WAStatus {
  status: string
  connectedNumber?: string
  reconnectAttempts?: number
  hasStoredCredentials?: boolean
  qr?: string | null
}

interface Channel {
  id: string
  displayName: string
  waJid: string
  functionTag: string
  memberCount: number | null
  active: boolean
  isAdminNotificationChannel: boolean
  visibility?: "private" | "team"
}

// Mirrors GET /api/whatsapp/groups — the server sends `name`, not `subject`;
// typing it wrong here blanked every row and crashed the search filter.
interface Group {
  jid: string
  name: string
  participantCount: number
}

/** What the picker shows for a chat: its subject, or a masked number when the
 *  subject is missing (DMs, groups whose metadata hasn't synced). */
function groupLabel(g: Group): string {
  if (g.name) return g.name
  const digits = g.jid.replace(/\D/g, "")
  return digits ? `•••• ${digits.slice(-4)}` : g.jid
}

async function getJson<T>(path: string): Promise<T> {
  const r = await fetch(`${BASE}${path}`, { credentials: "include" })
  if (!r.ok) throw new Error(String(r.status))
  return r.json() as Promise<T>
}

const DELIVERY_SETTINGS = [
  { label: "Default sender", value: "Munim Reports" },
  { label: "Quiet hours", value: "22:00 – 06:30 IST" },
  { label: "Retry on failure", value: "3 attempts, 10 min apart" },
  { label: "Delivery receipts", value: "Logged 90 days" },
]

export default function Channels() {
  const qc = useQueryClient()
  const [setupOpen, setSetupOpen] = React.useState(false)
  const [channelPanelOpen, setChannelPanelOpen] = React.useState(false)
  const [method, setMethod] = React.useState<"qr" | "pairing">("qr")
  const [showQr, setShowQr] = React.useState(false)
  const [query, setQuery] = React.useState("")
  const [promotedQuery, setPromotedQuery] = React.useState("")
  const [phoneMode, setPhoneMode] = React.useState(false)
  const [phoneCountryCode, setPhoneCountryCode] = React.useState("91")
  const [phoneNumber, setPhoneNumber] = React.useState("")

  const status = useQuery<WAStatus>({
    queryKey: ["wa-status"],
    queryFn: () => getJson<WAStatus>("/api/whatsapp/status"),
    // A reconnect can finish moments after a page loads. Keep the sender row
    // current while it is recovering instead of leaving "Connecting…" visible
    // for up to the normal idle refresh interval.
    refetchInterval: (query) =>
      query.state.data?.status === "connecting" || query.state.data?.status === "qr"
        ? 3_000
        : setupOpen
          ? 5_000
          : 30_000,
  })

  // Same endpoint "Unlink & replace number" (in the setup sheet) already
  // calls — the only difference is this one doesn't assume you're about to
  // scan a new QR code right after, so it confirms and toasts as a plain
  // disconnect rather than step one of relinking.
  const disconnect = useMutation({
    mutationFn: async () => {
      const res = await fetch(`${BASE}/api/whatsapp/reset-pairing`, {
        method: "POST",
        credentials: "include",
      })
      if (!res.ok) throw new Error("Couldn't disconnect")
    },
    onSuccess: () => {
      toast("Disconnected")
      status.refetch()
    },
    onError: (err: Error) => toast(err.message),
  })

  const channels = useQuery<Channel[]>({
    queryKey: ["channels"],
    queryFn: () => getJson<Channel[]>("/api/channels"),
  })

  const groups = useQuery<Group[]>({
    queryKey: ["wa-groups"],
    queryFn: () => getJson<Group[]>("/api/whatsapp/groups"),
    // Only meaningful once connected, and the call is slow when it isn't.
    enabled: channelPanelOpen && status.data?.status === "connected",
  })

  const promote = useMutation({
    // registerChannel surfaces the backend's own message (POST /api/channels),
    // which already distinguishes "number" from "group" — that beats a
    // hardcoded "Couldn't promote that group" shown verbatim for a
    // phone-number add that failed for an entirely different reason (most
    // commonly: it's already registered).
    mutationFn: (g: Group) =>
      registerChannel({ waJid: g.jid, displayName: groupLabel(g), functionTag: "leadership" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["channels"] })
      toast(phoneMode ? "Number added" : "Channel promoted")
      setPhoneNumber("")
      setPhoneMode(false)
    },
    onError: (err: Error) => toast(err.message),
  })

  const demote = useMutation({
    mutationFn: (id: string) =>
      fetch(`${BASE}/api/channels/${id}`, { method: "DELETE", credentials: "include" }).then((r) => {
        if (!r.ok) throw new Error("demote failed")
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["channels"] })
      toast("Channel removed")
    },
    onError: () => toast("Couldn't remove that channel"),
  })

  // Private (default) vs shared with every teammate. Visibility only governs
  // who can SEE/select the channel — delivery always still goes out over its
  // owner's own WhatsApp connection either way.
  const toggleVisibility = useMutation({
    mutationFn: (c: Channel) =>
      fetch(`${BASE}/api/channels/${c.id}`, {
        method: "PATCH",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ visibility: c.visibility === "team" ? "private" : "team" }),
      }).then((r) => {
        if (!r.ok) throw new Error("visibility update failed")
        return r.json()
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["channels"] })
    },
    onError: () => toast("Couldn't change who can see this channel"),
  })

  // The single channel a live-refresh request DMs — one at a time, so
  // picking a new one silently un-picks the previous (enforced server-side too).
  const setAdminNotifyChannel = useMutation({
    mutationFn: (id: string) =>
      fetch(`${BASE}/api/channels/${id}`, {
        method: "PATCH",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isAdminNotificationChannel: true }),
      }).then((r) => {
        if (!r.ok) throw new Error("update failed")
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["channels"] })
      toast("Live-request notifications go here now")
    },
    onError: () => toast("Couldn't set the notification channel"),
  })

  const connected = status.data?.status === "connected"
  const statusLabel = connected
    ? "Connected"
    : status.data?.status === "connecting"
      ? "Connecting…"
      : status.data?.status === "qr"
        ? "Waiting for scan…"
        : "Disconnected"

  const promoted = channels.data ?? []
  // Built for dozens of groups: the section filters by name once the list has
  // enough rows for scanning to beat searching.
  const visiblePromoted = promotedQuery
    ? promoted.filter((c) => (c.displayName ?? "").toLowerCase().includes(promotedQuery.toLowerCase()))
    : promoted
  // `subject` can be missing — a DM or a group whose metadata hasn't synced
  // yet arrives with no name. Filter on the fallback the row displays, so
  // typing can never crash and what matches is what the eye is matching.
  const visibleGroups = (groups.data ?? []).filter(
    (g) =>
      !promoted.some((c) => c.waJid === g.jid) &&
      (!query || groupLabel(g).toLowerCase().includes(query.toLowerCase())),
  )

  return (
    <div className="px-6 md:px-8 py-7 pb-16 max-w-[1280px] mx-auto w-full animate-rise">
      <div className="flex items-end justify-between gap-4 flex-wrap">
        <div>
          <span className="kicker">Config · delivery</span>
          <h1
            className="mt-3.5 font-semibold"
            style={{ fontSize: "clamp(26px, 3vw, 38px)", lineHeight: 1.1, letterSpacing: "-0.02em" }}
          >
            Channels
          </h1>
          <p className="mt-2 text-sm max-w-[620px]" style={{ color: "var(--mut)" }}>
            WhatsApp senders and the groups promoted to receive pulses.
          </p>
        </div>

        {/* Quiet status pill — the loud disconnect banner was removed in review.
            Neutral surface, accent text only when something is wrong. */}
        <button
          onClick={() => setSetupOpen(true)}
          className="flex items-center gap-2 rounded-[10px] border px-3.5 py-2 text-[12.5px]"
          style={{
            background: "var(--surface)",
            borderColor: "var(--rule)",
            color: connected ? "var(--mut)" : "var(--acc)",
          }}
        >
          <span
            className="w-1.5 h-1.5 rounded-full"
            style={{ background: connected ? "var(--pos)" : "var(--acc)" }}
          />
          Munim Reports · {statusLabel}
        </button>
      </div>

      {/* ── Senders ──────────────────────────────────────────────────── */}
      <section
        className="mt-6 rounded-[14px] border overflow-hidden"
        style={{ background: "var(--surface)", borderColor: "var(--rule)", boxShadow: "var(--shadow-sm)" }}
      >
        <div className="flex items-center gap-3 px-5 pt-4 pb-3">
          <h2 className="text-sm font-semibold flex-1">Senders</h2>
        </div>
        <div className="overflow-x-auto">
          <DataTable>
            <thead>
              <tr>
                <Th>Sender</Th>
                <Th>Number</Th>
                <Th>Status</Th>
                <Th align="right">&nbsp;</Th>
              </tr>
            </thead>
            <tbody>
              <Tr>
                <Td>
                  <button
                    onClick={() => setSetupOpen(true)}
                    className="text-left"
                  >
                    <span className="flex items-center gap-2 font-medium">
                      <span
                        className="w-1.5 h-1.5 rounded-full"
                        style={{ background: "var(--acc)" }}
                      />
                      Munim Reports
                    </span>
                    <span className="block text-[11px] pl-3.5" style={{ color: "var(--mut2)" }}>
                      {promoted.length} group{promoted.length === 1 ? "" : "s"} · default
                    </span>
                  </button>
                </Td>
                <Td mono>
                  {status.data?.connectedNumber
                    ? `•••• ${status.data.connectedNumber.replace(/\D/g, "").slice(-4)}`
                    : "—"}
                </Td>
                <Td>
                  <span style={{ color: connected ? "var(--pos)" : "var(--acc)" }}>
                    {statusLabel}
                  </span>
                </Td>
                <Td align="right">
                  {connected ? (
                    // Founder feedback, 2026-09-06: every path used to assume
                    // "replace" — the only disconnect was buried inside
                    // "Replace number…", worded as step one of relinking. A
                    // plain Disconnect, clubbed with Replace under one
                    // settings affordance rather than two competing buttons.
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <button
                          aria-label="Sender settings"
                          className="rounded-[9px] border p-1.5"
                          style={{ borderColor: "var(--rule2)", color: "var(--ink)" }}
                        >
                          <Settings className="w-3.5 h-3.5" />
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem onClick={() => setSetupOpen(true)}>
                          Replace number…
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          onClick={() => {
                            if (
                              window.confirm(
                                "Disconnect this number? WhatsApp delivery stops until you reconnect.",
                              )
                            )
                              disconnect.mutate()
                          }}
                          style={{ color: "var(--neg)" }}
                        >
                          Disconnect
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : (
                    <button
                      onClick={() => setSetupOpen(true)}
                      className="rounded-[9px] border px-2.5 py-1 text-[11.5px]"
                      style={{ borderColor: "var(--rule2)", color: "var(--ink)" }}
                    >
                      Re-link
                    </button>
                  )}
                </Td>
              </Tr>
            </tbody>
          </DataTable>
        </div>
      </section>

      {/* ── Promoted groups ──────────────────────────────────────────── */}
      {/* First-class on the page — this list was previously reachable only by
          clicking the sender's name, which read as a label, not a door. A
          WhatsApp group can only receive a pulse once promoted here, so the
          control that grows the list has to be visible where the list is. */}
      <section
        className="mt-3.5 rounded-[14px] border overflow-hidden"
        style={{ background: "var(--surface)", borderColor: "var(--rule)", boxShadow: "var(--shadow-sm)" }}
      >
        <div className="flex items-center gap-3 px-5 pt-4 pb-3 flex-wrap">
          <h2 className="text-sm font-semibold">Promoted groups</h2>
          <span className="text-[11.5px]" style={{ color: "var(--mut2)" }}>
            {promoted.length === 0
              ? "none yet"
              : `${promoted.length} group${promoted.length === 1 ? "" : "s"} can receive pulses`}
          </span>
          <span className="flex-1" />
          {promoted.length > 8 && (
            <span
              className="flex items-center gap-2 rounded-[9px] border px-2.5 py-1.5"
              style={{ borderColor: "var(--rule2)" }}
            >
              <Search className="w-3 h-3" style={{ color: "var(--mut2)" }} />
              <input
                value={promotedQuery}
                onChange={(e) => setPromotedQuery(e.target.value)}
                placeholder="Filter groups"
                className="bg-transparent outline-none text-[12px] w-[140px]"
                style={{ color: "var(--ink)" }}
              />
            </span>
          )}
          <button
            onClick={() => { setPhoneMode(false); setChannelPanelOpen(true) }}
            className="flex items-center gap-1.5 rounded-[9px] border px-3 py-1.5 text-[12px]"
            style={{ borderColor: "var(--rule2)", color: "var(--ink)" }}
          >
            <Plus className="w-3 h-3" />
            Promote a group
          </button>
          <button
            onClick={() => { setPhoneMode(true); setChannelPanelOpen(true) }}
            className="flex items-center gap-1.5 rounded-[9px] border px-3 py-1.5 text-[12px]"
            style={{ borderColor: "var(--rule2)", color: "var(--ink)" }}
          >
            <Plus className="w-3 h-3" />
            Add a phone number
          </button>
        </div>
        {channels.isLoading ? (
          <div className="px-5 pb-4">
            <Skeleton className="h-16 w-full" />
          </div>
        ) : promoted.length === 0 ? (
          <p className="px-5 pb-4 text-[12.5px]" style={{ color: "var(--mut2)" }}>
            Nothing promoted yet. A WhatsApp group can only receive a pulse once it&rsquo;s promoted
            here — pick one from the sender&rsquo;s chat list.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <DataTable>
              <thead>
                <tr>
                  <Th>Group</Th>
                  <Th>Members</Th>
                  <Th>Visibility</Th>
                  <Th>Live requests</Th>
                  <Th align="right">&nbsp;</Th>
                </tr>
              </thead>
              <tbody>
                {visiblePromoted.map((c) => (
                  <Tr key={c.id}>
                    <Td>
                      <span className="font-medium">{c.displayName}</span>
                      <span className="block text-[10.5px]" style={{ color: "var(--mut2)" }}>
                        {c.waJid.endsWith("@g.us")
                          ? "group"
                          : `direct · •••• ${c.waJid.replace(/\D/g, "").slice(-4)}`}
                      </span>
                    </Td>
                    <Td mono>{c.memberCount ?? "—"}</Td>
                    <Td>
                      <button
                        onClick={() => toggleVisibility.mutate(c)}
                        disabled={toggleVisibility.isPending}
                        title={
                          c.visibility === "team"
                            ? "Visible and usable by every teammate — click to make it private again"
                            : "Only you can see and use this channel — click to share it with the team"
                        }
                        className="flex items-center gap-1.5 text-[11.5px] disabled:cursor-default"
                        style={{ color: c.visibility === "team" ? "var(--acc)" : "var(--mut2)" }}
                      >
                        {c.visibility === "team" ? (
                          <Users className="w-3.5 h-3.5" />
                        ) : (
                          <Lock className="w-3.5 h-3.5" />
                        )}
                        {c.visibility === "team" ? "Shared with team" : "Private"}
                      </button>
                    </Td>
                    <Td>
                      <button
                        onClick={() => setAdminNotifyChannel.mutate(c.id)}
                        disabled={c.isAdminNotificationChannel || setAdminNotifyChannel.isPending}
                        title={
                          c.isAdminNotificationChannel
                            ? "Receives live-request notifications"
                            : "Send live-request notifications here"
                        }
                        className="flex items-center gap-1.5 text-[11.5px] disabled:cursor-default"
                        style={{ color: c.isAdminNotificationChannel ? "var(--acc)" : "var(--mut2)" }}
                      >
                        <Bell
                          className="w-3.5 h-3.5"
                          fill={c.isAdminNotificationChannel ? "currentColor" : "none"}
                        />
                        {c.isAdminNotificationChannel ? "Notifies here" : "Notify here"}
                      </button>
                    </Td>
                    <Td align="right">
                      <button
                        onClick={() => demote.mutate(c.id)}
                        aria-label={`Remove ${c.displayName}`}
                        className="rounded-[9px] border px-2.5 py-1 text-[11.5px]"
                        style={{ borderColor: "var(--rule2)", color: "var(--mut)" }}
                      >
                        Remove
                      </button>
                    </Td>
                  </Tr>
                ))}
                {visiblePromoted.length === 0 && (
                  <Tr>
                    <Td>
                      <span style={{ color: "var(--mut2)" }}>No groups match the filter.</span>
                    </Td>
                    <Td>&nbsp;</Td>
                    <Td>&nbsp;</Td>
                    <Td>&nbsp;</Td>
                    <Td>&nbsp;</Td>
                  </Tr>
                )}
              </tbody>
            </DataTable>
          </div>
        )}
      </section>

      {/* ── Delivery settings ────────────────────────────────────────── */}
      <section
        className="mt-3.5 rounded-[14px] border p-5"
        style={{ background: "var(--surface)", borderColor: "var(--rule)", boxShadow: "var(--shadow-sm)" }}
      >
        <h2 className="text-sm font-semibold">Delivery settings</h2>
        <div className="mt-3 flex flex-col">
          {DELIVERY_SETTINGS.map((s) => (
            <div
              key={s.label}
              className="flex items-center gap-3 py-2.5 border-t"
              style={{ borderColor: "var(--rule)" }}
            >
              <span className="text-[13px] w-[180px] shrink-0" style={{ color: "var(--mut)" }}>
                {s.label}
              </span>
              <span className="text-[13px] flex-1">{s.value}</span>
              <button
                onClick={() =>
                  toast(`Editing ${s.label.toLowerCase()} isn't wired up yet`, {
                    description: "Delivery settings are still fixed server-side.",
                  })
                }
                aria-label={`Edit ${s.label}`}
                className="flex items-center justify-center w-[26px] h-[26px] rounded-[9px] border"
                style={{ borderColor: "var(--rule)", color: "var(--mut2)" }}
              >
                <Pencil className="w-3 h-3" />
              </button>
            </div>
          ))}
        </div>
      </section>

      {/* ── Setup slide-over ─────────────────────────────────────────── */}
      <Sheet open={setupOpen} onOpenChange={setSetupOpen}>
        <SheetContent
          className="w-full sm:max-w-[460px] overflow-y-auto"
          style={{ background: "var(--surface)", borderColor: "var(--rule)" }}
        >
          <SheetHeader>
            <SheetTitle>WhatsApp setup</SheetTitle>
          </SheetHeader>

          <div className="mt-4 flex flex-col gap-1">
            <Diag label="Connection" value={statusLabel} tone={connected ? "pos" : "neg"} />
            <Diag label="Sender" value={status.data?.connectedNumber ?? "Not linked"} />
            <Diag label="Reconnect attempts" value={String(status.data?.reconnectAttempts ?? 0)} />
            <Diag
              label="Stored credentials"
              value={status.data?.hasStoredCredentials ? "Present" : "None"}
            />
          </div>

          {!connected ? (
            <>
              <div
                className="mt-5 rounded-[12px] border p-4"
                style={{ borderColor: "var(--rule)", background: "var(--bg)" }}
              >
                <h3 className="text-sm font-semibold">Link this WhatsApp account</h3>
                <div
                  className="mt-3 flex items-center rounded-[9px] border p-0.5 w-fit"
                  style={{ borderColor: "var(--rule2)" }}
                >
                  {(["qr", "pairing"] as const).map((m) => (
                    <button
                      key={m}
                      onClick={() => setMethod(m)}
                      className="rounded-[7px] px-3 py-1 text-[12px] font-medium"
                      style={{
                        background: method === m ? "var(--acc)" : "transparent",
                        color: method === m ? "#fff" : "var(--mut)",
                      }}
                    >
                      {m === "qr" ? "Scan QR" : "Pairing code"}
                    </button>
                  ))}
                </div>

                <p className="mt-3 text-[12.5px] leading-relaxed" style={{ color: "var(--mut)" }}>
                  {method === "qr"
                    ? "Open WhatsApp on the sender's phone → Linked devices → Link a device, then scan the code."
                    : "Enter the pairing code on the sender's phone under Linked devices → Link with phone number."}
                </p>

                {method === "qr" &&
                  (showQr ? (
                    <div
                      className="mt-3 rounded-[10px] p-3 flex items-center justify-center"
                      style={{ background: "#fff", minHeight: 200 }}
                    >
                      {status.data?.qr ? (
                        <img src={status.data.qr} alt="WhatsApp QR code" className="max-w-full" />
                      ) : (
                        <span className="text-[12px]" style={{ color: "#555" }}>
                          Waiting for a QR code…
                        </span>
                      )}
                    </div>
                  ) : (
                    <button
                      onClick={async () => {
                        setShowQr(true)
                        try {
                          const res = await fetch(`${BASE}/api/whatsapp/start-qr`, {
                            method: "POST",
                            credentials: "include",
                          })
                          if (!res.ok) {
                            // Don't leave the operator staring at "Waiting for a
                            // QR code…" that will never arrive.
                            const data = await res.json().catch(() => ({}))
                            toast("Couldn't start the QR flow", {
                              description:
                                (data as { error?: string }).error ?? `Request failed (${res.status})`,
                            })
                            setShowQr(false)
                          }
                        } catch {
                          toast("Couldn't start the QR flow", {
                            description: "Network error — check the server and try again.",
                          })
                          setShowQr(false)
                        }
                        status.refetch()
                      }}
                      className="mt-3 rounded-[10px] px-4 py-2 text-[13px] font-medium"
                      style={{ background: "var(--acc)", color: "#fff" }}
                    >
                      Show QR code
                    </button>
                  ))}

                <div className="mt-5 pt-4 border-t" style={{ borderColor: "var(--rule)" }}>
                  <button
                    onClick={async () => {
                      if (!window.confirm("Reset pairing and clear stored credentials?")) return
                      await fetch(`${BASE}/api/whatsapp/reset-pairing`, {
                        method: "POST",
                        credentials: "include",
                      })
                      toast("Pairing reset")
                      status.refetch()
                    }}
                    className="rounded-[9px] border px-3 py-1.5 text-[12px]"
                    style={{ borderColor: "var(--neg)", color: "var(--neg)" }}
                  >
                    Reset pairing
                  </button>
                  <p className="mt-2 text-[11.5px]" style={{ color: "var(--mut2)" }}>
                    If linking keeps failing, stored credentials may be interfering. Resetting
                    clears them so the next scan starts clean.
                  </p>
                </div>
              </div>
            </>
          ) : (
            <div className="mt-5 flex flex-col gap-2">
              <h3 className="text-sm font-semibold">Channels on this sender</h3>
              {promoted.map((c) => (
                <div key={c.id} className="text-[12.5px]" style={{ color: "var(--mut)" }}>
                  {c.displayName}
                </div>
              ))}
              <div className="flex gap-2 mt-3">
                <button
                  onClick={async () => {
                    await fetch(`${BASE}/api/whatsapp/send-test-message`, {
                      method: "POST",
                      credentials: "include",
                    })
                    toast("Test message sent")
                  }}
                  className="rounded-[10px] px-3.5 py-2 text-[12.5px] font-medium"
                  style={{ background: "var(--acc)", color: "#fff" }}
                >
                  Send test message
                </button>
              </div>

              {/* Replace the linked number. reset-pairing works while connected
                  (it closes the socket and clears creds), but this sheet used
                  to offer it only when disconnected — leaving no path from a
                  healthy connection to a different number. */}
              <div className="mt-5 pt-4 border-t" style={{ borderColor: "var(--rule)" }}>
                <h3 className="text-sm font-semibold">Replace the linked number</h3>
                <p className="mt-1.5 text-[12.5px] leading-relaxed" style={{ color: "var(--mut)" }}>
                  Unlinks {status.data?.connectedNumber ? `•••• ${status.data.connectedNumber.replace(/\D/g, "").slice(-4)}` : "the current number"} and
                  starts a fresh QR / pairing flow for the new one. Promoted groups stay promoted,
                  but pulses can&rsquo;t send until the new number is linked — and the new account
                  must be a member of those groups to deliver to them.
                </p>
                <button
                  onClick={async () => {
                    if (
                      !window.confirm(
                        "Unlink the current number? WhatsApp delivery stops until a new number is linked.",
                      )
                    )
                      return
                    const res = await fetch(`${BASE}/api/whatsapp/reset-pairing`, {
                      method: "POST",
                      credentials: "include",
                    }).catch(() => null)
                    if (!res?.ok) {
                      toast("Couldn't unlink the number")
                      return
                    }
                    toast("Unlinked — link the new number below")
                    setShowQr(false)
                    status.refetch()
                  }}
                  className="mt-2.5 rounded-[9px] border px-3 py-1.5 text-[12px]"
                  style={{ borderColor: "var(--neg)", color: "var(--neg)" }}
                >
                  Unlink &amp; replace number
                </button>
              </div>
            </div>
          )}
        </SheetContent>
      </Sheet>

      {/* ── Sender channel panel ─────────────────────────────────────── */}
      <Sheet open={channelPanelOpen} onOpenChange={setChannelPanelOpen}>
        <SheetContent
          className="w-full sm:max-w-[480px] overflow-y-auto"
          style={{ background: "var(--surface)", borderColor: "var(--rule)" }}
        >
          <SheetHeader>
            <SheetTitle>{phoneMode ? "Add a phone number" : "Promote a group"}</SheetTitle>
          </SheetHeader>

          {phoneMode ? (
            <>
              <p className="mt-3 text-[12.5px] leading-relaxed" style={{ color: "var(--mut)" }}>
                Sends as a direct message, not a group — for one person who isn&rsquo;t in a
                promoted group, or a test number. Works whether or not the sender is connected
                right now; the message queues until it links.
              </p>
              <div className="mt-3 flex gap-1.5">
                <input
                  value={phoneCountryCode}
                  onChange={(e) => setPhoneCountryCode(e.target.value.replace(/\D/g, "").slice(0, 3))}
                  placeholder="91"
                  className="w-14 text-center rounded-[9px] border px-2 py-2 text-[13px] bg-transparent outline-none"
                  style={{ borderColor: "var(--rule2)", color: "var(--ink)" }}
                />
                <input
                  value={phoneNumber}
                  onChange={(e) => setPhoneNumber(e.target.value.replace(/\D/g, "").slice(0, 12))}
                  placeholder="9876543210"
                  className="flex-1 rounded-[9px] border px-3 py-2 text-[13px] bg-transparent outline-none"
                  style={{ borderColor: "var(--rule2)", color: "var(--ink)" }}
                  autoFocus
                />
              </div>
              <button
                disabled={phoneNumber.length < 6 || promote.isPending}
                onClick={() =>
                  promote.mutate({
                    jid: `${phoneCountryCode}${phoneNumber}@s.whatsapp.net`,
                    name: `+${phoneCountryCode} ${phoneNumber}`,
                    participantCount: 0,
                  })
                }
                className="mt-3 rounded-[10px] px-4 py-2 text-[13px] font-medium disabled:opacity-50"
                style={{ background: "var(--acc)", color: "#fff" }}
              >
                Add channel
              </button>
            </>
          ) : (
          <>
          <p className="mt-3 text-[12.5px] leading-relaxed" style={{ color: "var(--mut)" }}>
            The sender&rsquo;s chats and groups. Promoting one lets pulses pick it as a recipient —
            it appears in the Promoted groups list and in every pulse&rsquo;s Group section.
          </p>
          {!connected ? (
            <p className="mt-2 text-[12.5px]" style={{ color: "var(--mut2)" }}>
              Connect the sender first — the chat list comes from the linked device.
            </p>
          ) : (
            <>
              <div
                className="mt-2 flex items-center gap-2 rounded-[9px] border px-3 py-2"
                style={{ borderColor: "var(--rule2)" }}
              >
                <Search className="w-3.5 h-3.5" style={{ color: "var(--mut2)" }} />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search chats"
                  className="flex-1 bg-transparent outline-none text-[13px]"
                  style={{ color: "var(--ink)" }}
                />
              </div>
              <div className="mt-2 overflow-y-auto" style={{ maxHeight: 260 }}>
                {groups.isLoading ? (
                  <Skeleton className="h-24 w-full" />
                ) : visibleGroups.length === 0 ? (
                  <p className="text-[12.5px] py-2" style={{ color: "var(--mut2)" }}>
                    No matching chats.
                  </p>
                ) : (
                  visibleGroups.map((g) => (
                    <div
                      key={g.jid}
                      className="flex items-center gap-2.5 py-2 border-b"
                      style={{ borderColor: "var(--rule)" }}
                    >
                      <span className="flex-1 min-w-0">
                        <span className="block text-[12.5px] truncate">{groupLabel(g)}</span>
                        <span className="block text-[10.5px]" style={{ color: "var(--mut2)" }}>
                          {g.participantCount} members
                        </span>
                      </span>
                      <button
                        onClick={() => promote.mutate(g)}
                        className="rounded-[9px] border px-2.5 py-1 text-[11.5px]"
                        style={{ borderColor: "var(--rule2)", color: "var(--ink)" }}
                      >
                        Promote
                      </button>
                    </div>
                  ))
                )}
              </div>
            </>
          )}
          </>
          )}
        </SheetContent>
      </Sheet>
    </div>
  )
}

function Diag({ label, value, tone }: { label: string; value: string; tone?: "pos" | "neg" }) {
  return (
    <div className="flex items-center gap-3 py-2 border-b" style={{ borderColor: "var(--rule)" }}>
      <span className="text-[12.5px] flex-1" style={{ color: "var(--mut)" }}>
        {label}
      </span>
      <span
        className="text-[12.5px]"
        style={{ color: tone === "pos" ? "var(--pos)" : tone === "neg" ? "var(--acc)" : "var(--ink)" }}
      >
        {value}
      </span>
    </div>
  )
}
