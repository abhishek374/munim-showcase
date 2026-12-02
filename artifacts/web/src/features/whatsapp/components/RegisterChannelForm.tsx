import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Spinner } from '@/components/ui/spinner'
import { Search, Users, Phone, CheckCircle2, AlertCircle, ArrowLeft } from 'lucide-react'
import { searchAvailableGroups, registerChannel } from '../api'
import { FUNCTION_TAGS, type AvailableGroup, type Channel, type FunctionTag } from '../types'

/** What Step 2 needs, whether it came from the group picker or a typed number. */
type PickedTarget = { jid: string; name: string; participantCount?: number }

/** Digits-only, default +91 (India) — matches the founder's own seeded channel format. */
function phoneToJid(countryCode: string, digits: string): string {
  return `${countryCode.replace(/\D/g, '')}${digits.replace(/\D/g, '')}@s.whatsapp.net`
}

/**
 * "Register a channel" flow — group or individual phone number.
 * Step 1: search+pick a WhatsApp group, or type a phone number directly
 * (there's no picker for individuals — WhatsApp only lists groups you're a
 * participant in, never arbitrary contacts). Step 2: name it, tag it, own it.
 */
export function RegisterChannelForm({
  onRegistered,
  onCancel,
}: {
  onRegistered?: (channel: Channel) => void
  onCancel?: () => void
}) {
  const qc = useQueryClient()
  const [mode, setMode] = useState<'group' | 'phone'>('group')
  const [query, setQuery] = useState('')
  const [countryCode, setCountryCode] = useState('91')
  const [phoneDigits, setPhoneDigits] = useState('')
  const [picked, setPicked] = useState<PickedTarget | null>(null)
  const [displayName, setDisplayName] = useState('')
  const [functionTag, setFunctionTag] = useState<FunctionTag>('ops')
  const [owner, setOwner] = useState('')
  // Private by default — only you can see/use it until you share it. It still
  // always sends over YOUR own WhatsApp connection either way.
  const [sharedWithTeam, setSharedWithTeam] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const trimmed = query.trim()
  const { data: groups = [], isLoading, error: searchError } = useQuery({
    queryKey: ['available-groups', trimmed],
    queryFn: () => searchAvailableGroups(trimmed),
    enabled: trimmed.length >= 2, // search-first: no full list dump
  })

  const registerMutation = useMutation({
    mutationFn: registerChannel,
    onSuccess: (channel) => {
      qc.invalidateQueries({ queryKey: ['channels'] })
      qc.invalidateQueries({ queryKey: ['available-groups'] })
      qc.invalidateQueries({ queryKey: ['pulse-suggestions'] })
      onRegistered?.(channel)
    },
    onError: (err: Error) => setError(err.message),
  })

  // ── Step 2: name + tag ────────────────────────────────────────────────────
  if (picked) {
    return (
      <div className="space-y-3">
        <button
          className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
          onClick={() => { setPicked(null); setError(null) }}
        >
          <ArrowLeft className="w-3 h-3" /> {mode === 'phone' ? 'Change number' : 'Pick a different group'}
        </button>

        <div className="rounded-md border border-border p-2.5 text-sm">
          <span className="font-medium">{picked.name}</span>
          <span className="text-xs text-muted-foreground ml-2">
            {picked.participantCount !== undefined ? (
              <>
                <Users className="w-3 h-3 inline mr-0.5" />
                {picked.participantCount}
              </>
            ) : (
              <>
                <Phone className="w-3 h-3 inline mr-0.5" />
                Individual
              </>
            )}
          </span>
        </div>

        <div className="space-y-2">
          <label className="text-xs font-medium text-muted-foreground">Channel name</label>
          <Input
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            placeholder={picked.name}
            className="h-8 text-sm"
          />
        </div>

        <div className="space-y-2">
          <label className="text-xs font-medium text-muted-foreground">Function</label>
          <div className="flex flex-wrap gap-1.5">
            {FUNCTION_TAGS.map((tag) => (
              <button
                key={tag}
                onClick={() => setFunctionTag(tag)}
                className={`px-2.5 py-1 rounded-full text-xs border transition-colors ${
                  functionTag === tag
                    ? 'border-primary bg-primary/10 text-primary font-medium'
                    : 'border-border text-muted-foreground hover:border-primary/40'
                }`}
              >
                {tag}
              </button>
            ))}
          </div>
        </div>

        <div className="space-y-2">
          <label className="text-xs font-medium text-muted-foreground">Owner (name or phone)</label>
          <Input
            value={owner}
            onChange={(e) => setOwner(e.target.value)}
            placeholder="admin"
            className="h-8 text-sm"
          />
        </div>

        <label className="flex items-start gap-2 text-xs cursor-pointer">
          <input
            type="checkbox"
            checked={sharedWithTeam}
            onChange={(e) => setSharedWithTeam(e.target.checked)}
            className="mt-0.5"
          />
          <span>
            <span className="font-medium">Share with team</span>
            <span className="block text-muted-foreground">
              Off by default — only you can see and use this channel. It always sends over your own
              WhatsApp connection either way.
            </span>
          </span>
        </label>

        {error && (
          <div className="flex items-start gap-2 text-destructive text-xs p-2 bg-destructive/5 rounded-md">
            <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        <div className="flex gap-2">
          <Button
            size="sm"
            className="flex-1"
            disabled={registerMutation.isPending}
            onClick={() =>
              registerMutation.mutate({
                waJid: picked.jid,
                displayName: displayName.trim() || picked.name,
                functionTag,
                owner: owner.trim() || undefined,
                visibility: sharedWithTeam ? 'team' : 'private',
              })
            }
          >
            {registerMutation.isPending ? <Spinner className="w-3.5 h-3.5 mr-1.5" /> : null}
            Register channel
          </Button>
          {onCancel && (
            <Button size="sm" variant="ghost" onClick={onCancel}>
              Cancel
            </Button>
          )}
        </div>
      </div>
    )
  }

  // ── Step 1: search-first group picker, or a typed phone number ─────────────
  return (
    <div className="space-y-3">
      <div
        className="flex items-center rounded-[9px] border p-0.5 w-fit"
        style={{ borderColor: 'hsl(var(--border))' }}
      >
        {([
          { key: 'group' as const, label: 'WhatsApp group' },
          { key: 'phone' as const, label: 'Phone number' },
        ]).map((m) => (
          <button
            key={m.key}
            onClick={() => { setMode(m.key); setError(null) }}
            className={`rounded-[7px] px-2.5 py-1 text-xs font-medium transition-colors ${
              mode === m.key ? 'bg-primary text-primary-foreground' : 'text-muted-foreground'
            }`}
          >
            {m.label}
          </button>
        ))}
      </div>

      {mode === 'phone' ? (
        <div className="space-y-2">
          <label className="text-xs font-medium text-muted-foreground">
            Phone number (with country code, no + or spaces)
          </label>
          <div className="flex gap-1.5">
            <Input
              value={countryCode}
              onChange={(e) => setCountryCode(e.target.value.replace(/\D/g, '').slice(0, 3))}
              placeholder="91"
              className="h-8 text-sm w-14 text-center"
            />
            <Input
              value={phoneDigits}
              onChange={(e) => setPhoneDigits(e.target.value.replace(/\D/g, '').slice(0, 12))}
              placeholder="9876543210"
              className="h-8 text-sm flex-1"
              autoFocus
            />
          </div>
          <p className="text-xs text-muted-foreground">
            Sends as a direct message, not a group — useful for one person who isn't in a
            promoted group, or a test number.
          </p>
          <Button
            size="sm"
            disabled={phoneDigits.length < 6}
            onClick={() => {
              const jid = phoneToJid(countryCode, phoneDigits)
              setPicked({ jid, name: `+${countryCode} ${phoneDigits}` })
              setDisplayName(`+${countryCode} ${phoneDigits}`)
            }}
          >
            Continue
          </Button>
          {onCancel && (
            <Button size="sm" variant="ghost" onClick={onCancel}>
              Cancel
            </Button>
          )}
        </div>
      ) : (
        <>
      <div className="relative">
        <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search your WhatsApp groups by name…"
          className="h-8 pl-8 text-sm"
          autoFocus
        />
      </div>

      {trimmed.length < 2 && (
        <p className="text-xs text-muted-foreground">
          Type at least 2 characters to search. Only registered channels can receive reports.
        </p>
      )}

      {isLoading && (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Spinner className="w-3.5 h-3.5" /> Searching…
        </div>
      )}

      {searchError != null && (
        <div className="flex items-start gap-2 text-destructive text-xs p-2 bg-destructive/5 rounded-md">
          <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span>{searchError instanceof Error ? searchError.message : String(searchError)}</span>
        </div>
      )}

      {trimmed.length >= 2 && !isLoading && !searchError && (
        <div className="space-y-1.5 max-h-56 overflow-y-auto">
          {groups.length === 0 && (
            <p className="text-xs text-muted-foreground p-2 text-center border border-dashed rounded-md">
              No groups match "{trimmed}"
            </p>
          )}
          {groups.map((g) => (
            <button
              key={g.jid}
              disabled={g.registered}
              onClick={() => {
                setPicked(g)
                setDisplayName(g.name)
              }}
              className={`w-full text-left p-2.5 rounded-md border text-sm transition-colors ${
                g.registered
                  ? 'border-border/50 opacity-50 cursor-not-allowed'
                  : 'border-border hover:border-primary/50 hover:bg-muted/30'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate">{g.name}</span>
                <span className="flex items-center gap-2 shrink-0">
                  <span className="text-xs text-muted-foreground">
                    <Users className="w-3 h-3 inline mr-0.5" />
                    {g.participantCount}
                  </span>
                  {g.registered && (
                    <Badge variant="outline" className="text-[10px] gap-1">
                      <CheckCircle2 className="w-2.5 h-2.5" /> Registered
                    </Badge>
                  )}
                </span>
              </div>
            </button>
          ))}
        </div>
      )}

      {onCancel && (
        <Button size="sm" variant="ghost" onClick={onCancel} className="w-full">
          Cancel
        </Button>
      )}
        </>
      )}
    </div>
  )
}
