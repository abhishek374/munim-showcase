import type {
  GroupInfo,
  Subscription,
  DeliveryLog,
  WAStatus,
  AvailableGroup,
  Channel,
  ChannelVisibility,
  FunctionTag,
  PulseSuggestions,
  PulseDelivery,
  SubscriptionMatrix,
} from './types'

export const BASE = import.meta.env.BASE_URL.replace(/\/$/, "")

// ── Fetch helpers ─────────────────────────────────────────────────────────────

export async function fetchGroups(): Promise<GroupInfo[]> {
  const res = await fetch(`${BASE}/api/whatsapp/groups`, { credentials: 'include' })
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}

export async function fetchSubscriptions(): Promise<Subscription[]> {
  const res = await fetch(`${BASE}/api/whatsapp/subscriptions`, { credentials: 'include' })
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}

export async function fetchDeliveryLog(subscriptionId: string): Promise<DeliveryLog[]> {
  const res = await fetch(
    `${BASE}/api/whatsapp/subscriptions/${subscriptionId}/delivery-log?limit=5`,
    { credentials: 'include' }
  )
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}

export async function fetchGlobalDeliveryLog(): Promise<DeliveryLog[]> {
  const res = await fetch(
    `${BASE}/api/whatsapp/subscriptions/delivery-log?limit=50`,
    { credentials: 'include' }
  )
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}

export async function fetchWAStatus(): Promise<WAStatus> {
  const res = await fetch(`${BASE}/api/whatsapp/status`, { credentials: 'include' })
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}

// ── Channels ──────────────────────────────────────────────────────────────────

async function jsonOrThrow<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let msg = await res.text()
    try {
      msg = (JSON.parse(msg) as { error?: string }).error ?? msg
    } catch {
      // keep raw text
    }
    throw new Error(msg)
  }
  return res.json() as Promise<T>
}

export async function fetchChannels(): Promise<Channel[]> {
  const res = await fetch(`${BASE}/api/channels`, { credentials: 'include' })
  return jsonOrThrow(res)
}

/** Search-first raw group picker — the only surface that shows raw groups. */
export async function searchAvailableGroups(q: string): Promise<AvailableGroup[]> {
  const res = await fetch(
    `${BASE}/api/channels/available-groups?q=${encodeURIComponent(q)}`,
    { credentials: 'include' },
  )
  return jsonOrThrow(res)
}

export async function registerChannel(input: {
  waJid: string
  displayName: string
  functionTag: FunctionTag
  owner?: string
  visibility?: ChannelVisibility
}): Promise<Channel> {
  const res = await fetch(`${BASE}/api/channels`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
    credentials: 'include',
  })
  return jsonOrThrow(res)
}

/**
 * Register a channel, or — when that exact waJid is already one — resolve to
 * the existing channel's id instead of throwing. For a "type a number, send
 * to it" flow (SendTileToWhatsApp's inline add), a number someone already
 * added is not a failure to report, it is the channel to send to.
 */
export async function registerChannelOrExisting(input: {
  waJid: string
  displayName: string
  functionTag: FunctionTag
  owner?: string
  visibility?: ChannelVisibility
}): Promise<{ channelId: string; displayName: string; alreadyExisted: boolean }> {
  const res = await fetch(`${BASE}/api/channels`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
    credentials: 'include',
  })
  if (res.status === 409) {
    const body = (await res.json().catch(() => ({}))) as { error?: string; channelId?: string }
    if (body.channelId) return { channelId: body.channelId, displayName: input.displayName, alreadyExisted: true }
    throw new Error(body.error ?? 'That number is already registered')
  }
  const channel = await jsonOrThrow<Channel>(res)
  return { channelId: channel.id, displayName: channel.displayName, alreadyExisted: false }
}

export async function updateChannel(
  id: string,
  patch: Partial<Pick<Channel, 'displayName' | 'functionTag' | 'owner' | 'active' | 'visibility'>>,
): Promise<Channel> {
  const res = await fetch(`${BASE}/api/channels/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
    credentials: 'include',
  })
  return jsonOrThrow(res)
}

/**
 * Deregister a channel. Returns { blocked: true, activeSubscriptions } when
 * the channel has active subscriptions and force was not set.
 */
export async function deregisterChannel(
  id: string,
  force = false,
): Promise<{ ok?: boolean; blocked?: boolean; activeSubscriptions?: number; error?: string }> {
  const res = await fetch(`${BASE}/api/channels/${id}?force=${force}`, {
    method: 'DELETE',
    credentials: 'include',
  })
  if (res.status === 409) {
    const body = (await res.json()) as { error: string; activeSubscriptions: number }
    return { blocked: true, ...body }
  }
  return jsonOrThrow(res)
}

// ── Pulse delivery (subscriptions v2) ─────────────────────────────────────────

export async function fetchSuggestions(reportType: string): Promise<PulseSuggestions> {
  const res = await fetch(
    `${BASE}/api/whatsapp/subscriptions/suggestions?reportType=${encodeURIComponent(reportType)}`,
    { credentials: 'include' },
  )
  return jsonOrThrow(res)
}

export async function fetchPulseDelivery(reportType: string): Promise<PulseDelivery[]> {
  const res = await fetch(
    `${BASE}/api/whatsapp/subscriptions/for-pulse?reportType=${encodeURIComponent(reportType)}`,
    { credentials: 'include' },
  )
  return jsonOrThrow(res)
}

export async function activatePulse(input: {
  reportType: string
  channelIds: string[]
  time: string
  days: string
  scope?: string
}): Promise<{ ok: boolean; subscriptions: Subscription[] }> {
  const res = await fetch(`${BASE}/api/whatsapp/subscriptions/activate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
    credentials: 'include',
  })
  return jsonOrThrow(res)
}

export async function deactivatePulse(reportType: string): Promise<{ ok: boolean; deactivated: number }> {
  const res = await fetch(`${BASE}/api/whatsapp/subscriptions/deactivate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reportType }),
    credentials: 'include',
  })
  return jsonOrThrow(res)
}

export async function fetchSubscriptionMatrix(): Promise<SubscriptionMatrix> {
  const res = await fetch(`${BASE}/api/whatsapp/subscriptions/matrix`, { credentials: 'include' })
  return jsonOrThrow(res)
}

export async function updateSubscription(
  id: string,
  patch: { enabled?: boolean; pausedUntil?: string | null; scheduleCron?: string },
): Promise<Subscription> {
  const res = await fetch(`${BASE}/api/whatsapp/subscriptions/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
    credentials: 'include',
  })
  return jsonOrThrow(res)
}

export async function removeSubscription(id: string): Promise<void> {
  const res = await fetch(`${BASE}/api/whatsapp/subscriptions/${id}`, {
    method: 'DELETE',
    credentials: 'include',
  })
  await jsonOrThrow(res)
}
