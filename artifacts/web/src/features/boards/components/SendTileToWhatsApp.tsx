/**
 * "Send to WhatsApp" tile-menu action — a quick, one-off send of a single
 * board tile to a promoted channel, no pulse involved.
 *
 * Reuses the existing channel list (GET /api/channels, the same registered
 * groups/individuals the pulse composer's delivery picker shows) rather than
 * building a second picker; sending goes through
 * useSendCardToWhatsApp -> POST /api/boards/:slug/cards/:cardId/send-whatsapp,
 * which renders with the exact same pair a pulse "answer" card uses on send.
 */
import { useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Link } from "wouter"
import { toast } from "sonner"
import { Loader2, Plus } from "lucide-react"
import { WhatsAppMark } from "@/components/WhatsAppMark"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Textarea } from "@/components/ui/textarea"
import { fetchChannels, fetchWAStatus, registerChannelOrExisting } from "@/features/whatsapp/api"
import { useSendCardToWhatsApp } from "../api"

export function SendTileToWhatsApp({ slug, cardId }: { slug: string; cardId: string }) {
  const [open, setOpen] = useState(false)
  const [note, setNote] = useState("")
  // A one-off recipient not already promoted as a channel — founder feedback,
  // 2026-09-06: the picker only ever offered pre-registered channels, with no
  // way to reach a new number without leaving the board for the Channels
  // page first. Registering it here reuses the exact same POST /api/channels
  // the Channels page's own "Add a phone number" flow calls.
  const [addingNumber, setAddingNumber] = useState(false)
  const [countryCode, setCountryCode] = useState("91")
  const [phoneNumber, setPhoneNumber] = useState("")
  const qc = useQueryClient()
  const { data: channels = [], isLoading } = useQuery({
    queryKey: ["channels"],
    queryFn: fetchChannels,
    enabled: open,
    staleTime: 30_000,
  })
  // Checked before the channel list renders — a picker full of channels that
  // will just fail on send is worse than no picker at all. Shares the
  // 'wa-status' cache key with the Channels page / ConnectionStatusPill.
  const { data: waStatus, isLoading: waLoading } = useQuery({
    queryKey: ["wa-status"],
    queryFn: fetchWAStatus,
    enabled: open,
    staleTime: 10_000,
  })
  const waConnected = waStatus?.status === "connected"
  const send = useSendCardToWhatsApp()
  const activeChannels = channels.filter((c) => c.active)

  function sendTo(channelId: string, displayName: string) {
    send.mutate(
      { slug, cardId, channelId, note },
      {
        onSuccess: () => {
          toast(`Sent to ${displayName}`)
          setNote("")
        },
        onError: (e) => toast(e instanceof Error ? e.message : "Couldn't send to WhatsApp"),
      },
    )
  }

  const addAndSend = useMutation({
    mutationFn: () =>
      registerChannelOrExisting({
        waJid: `${countryCode}${phoneNumber}@s.whatsapp.net`,
        displayName: `+${countryCode} ${phoneNumber}`,
        functionTag: "leadership",
      }),
    onSuccess: (result) => {
      qc.invalidateQueries({ queryKey: ["channels"] })
      // A number already registered isn't a failure here — the mutation
      // resolved to the existing channel, so sending to it is still exactly
      // what was asked for.
      if (result.alreadyExisted) toast(`Already added as ${result.displayName} — sending there`)
      sendTo(result.channelId, result.displayName)
      setAddingNumber(false)
      setPhoneNumber("")
      // Unlike the channel list's DropdownMenuItem rows, this is a plain
      // <button> — Radix's close-on-select never fires for it, so the menu
      // would otherwise sit open after a send that already succeeded.
      setOpen(false)
    },
    onError: (e) => toast(e instanceof Error ? e.message : "Couldn't add that number"),
  })

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <button
          aria-label="Send to WhatsApp"
          title="Send this tile to a WhatsApp channel now"
          disabled={send.isPending}
          className="rounded-[6px] p-1 transition-colors"
          style={{ color: send.isPending ? "var(--acc)" : "var(--pos)" }}
          onMouseEnter={(e) => (e.currentTarget.style.background = "var(--hov)")}
          onMouseLeave={(e) => (e.currentTarget.style.background = "")}
        >
          {send.isPending ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <WhatsAppMark size={14} />
          )}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[240px]">
        <DropdownMenuLabel className="text-[11px] font-normal" style={{ color: "var(--mut2)" }}>
          Send this tile to…
        </DropdownMenuLabel>
        {waLoading ? (
          <div className="px-2 py-3 text-[12px]" style={{ color: "var(--mut2)" }}>
            Checking WhatsApp connection…
          </div>
        ) : !waConnected ? (
          // Same treatment as a picked-but-disconnected channel elsewhere in
          // the app: say so plainly, point at Channels, don't offer a list
          // that would just fail on send.
          <div className="px-2 py-3 flex flex-col gap-1.5">
            <span className="text-[12px]" style={{ color: "var(--mut2)" }}>
              WhatsApp isn&rsquo;t connected yet.
            </span>
            <Link
              href="/channels"
              onClick={() => setOpen(false)}
              className="text-[12px] font-medium"
              style={{ color: "var(--acc)" }}
            >
              Connect it on the Channels page →
            </Link>
          </div>
        ) : (
          <>
            <div className="px-2 pb-1.5" onClick={(e) => e.stopPropagation()}>
              <Textarea
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Add a note (optional)…"
                rows={2}
                className="text-[12px] resize-none"
                maxLength={500}
              />
            </div>
            <DropdownMenuSeparator />
            {isLoading ? (
              <div className="px-2 py-3 text-[12px]" style={{ color: "var(--mut2)" }}>
                Loading channels…
              </div>
            ) : activeChannels.length === 0 ? (
              <div className="px-2 py-2 text-[12px]" style={{ color: "var(--mut2)" }}>
                No promoted channels yet.
              </div>
            ) : (
              activeChannels.map((ch) => (
                <DropdownMenuItem key={ch.id} onClick={() => sendTo(ch.id, ch.displayName)}>
                  <span className="flex-1 truncate">{ch.displayName}</span>
                  <span className="text-[10.5px] shrink-0" style={{ color: "var(--mut2)" }}>
                    {ch.functionTag}
                  </span>
                </DropdownMenuItem>
              ))
            )}
            <DropdownMenuSeparator />
            {addingNumber ? (
              <div className="px-2 py-1.5 flex flex-col gap-1.5" onClick={(e) => e.stopPropagation()}>
                <div className="flex gap-1.5">
                  <input
                    value={countryCode}
                    onChange={(e) => setCountryCode(e.target.value.replace(/\D/g, "").slice(0, 3))}
                    placeholder="91"
                    className="w-12 text-center rounded-[7px] border px-1.5 py-1.5 text-[12px] bg-transparent outline-none"
                    style={{ borderColor: "var(--rule2)", color: "var(--ink)" }}
                  />
                  <input
                    value={phoneNumber}
                    onChange={(e) => setPhoneNumber(e.target.value.replace(/\D/g, "").slice(0, 12))}
                    placeholder="9876543210"
                    autoFocus
                    className="flex-1 min-w-0 rounded-[7px] border px-2 py-1.5 text-[12px] bg-transparent outline-none"
                    style={{ borderColor: "var(--rule2)", color: "var(--ink)" }}
                  />
                </div>
                <button
                  disabled={phoneNumber.length < 6 || addAndSend.isPending}
                  onClick={() => addAndSend.mutate()}
                  className="rounded-[7px] px-3 py-1.5 text-[12px] font-medium disabled:opacity-50"
                  style={{ background: "var(--pos)", color: "#fff" }}
                >
                  {addAndSend.isPending ? "Sending…" : "Add & send"}
                </button>
              </div>
            ) : (
              // onSelect + preventDefault, not onClick: Radix closes the menu
              // on an Item's selection regardless of onClick, which would hide
              // the input row the instant it appeared.
              <DropdownMenuItem
                onSelect={(e) => {
                  e.preventDefault()
                  setAddingNumber(true)
                }}
              >
                <Plus className="w-3.5 h-3.5" style={{ color: "var(--mut2)" }} />
                <span>Send to a different number…</span>
              </DropdownMenuItem>
            )}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
