// ── Types ─────────────────────────────────────────────────────────────────────

export interface GroupInfo {
  jid: string
  name: string
  participantCount: number
}

/** Raw group as returned by the register-a-channel picker endpoint. */
export interface AvailableGroup {
  jid: string
  name: string
  participantCount: number
  registered: boolean
}

export type FunctionTag = 'ops' | 'inventory' | 'sales' | 'finance' | 'leadership'

export const FUNCTION_TAGS: FunctionTag[] = ['ops', 'inventory', 'sales', 'finance', 'leadership']

/** 'private' (default): only the owner sees/uses it. 'team': every teammate can. */
export type ChannelVisibility = 'private' | 'team'

export interface Channel {
  id: string
  waJid: string
  displayName: string
  functionTag: FunctionTag
  owner: string
  ownerUserId?: string | null
  visibility?: ChannelVisibility
  memberCount: number | null
  active: boolean
  registeredAt: string
  registeredBy: string
  // Annotations from the list endpoint
  activeSubscriptions?: number
  totalSubscriptions?: number
  lastDelivered?: string | null
}

export interface ChannelSuggestion {
  channelId: string
  displayName: string
  functionTag: FunctionTag
  waJid: string
  memberCount: number | null
  suggested: boolean
  reason: string | null
}

export interface PulseSuggestions {
  reportType: string
  cadence: string
  channels: ChannelSuggestion[]
  time: {
    primary: { time: string; reason: string | null }
    alternates: string[]
  }
}

/** Active channel-linked subscription summary for a pulse card. */
export interface PulseDelivery {
  id: string
  channelId: string
  scope: string
  sendTime: string
  days: string
  scheduleHuman: string
}

export interface MatrixCell {
  subscriptionId: string
  reportType: string
  channelId: string
  channelName: string
  functionTag: FunctionTag
  owner: string
  scope: string
  scheduleHuman: string
  sendTime: string | null
  days: string | null
  paused: boolean
}

export interface SubscriptionMatrix {
  cells: MatrixCell[]
  channels: Channel[]
}

export interface Subscription {
  id: string
  reportType: string
  targetJid: string
  channelId?: string | null
  scope: string
  scheduleCron: string
  sendTime?: string | null
  days?: string | null
  timezone: string
  enabled: boolean
  pausedUntil?: string | null
  scheduleHuman: string
  groupName?: string
  channelName?: string | null
  functionTag?: FunctionTag | null
  createdAt: string
}

export interface DeliveryLog {
  id: string
  subscriptionId: string
  scheduledFor: string
  sentAt?: string | null
  status: string
  reason?: string | null
  messageId?: string | null
  renderMs?: number | null
  // Joined fields (from global log endpoint)
  subscriptionName?: string
}

export interface WAStatus {
  status: 'connecting' | 'qr' | 'connected' | 'disconnected'
  qr?: string
  qrReceivedAt?: string
  connectedNumber?: string
  pairingCode?: string
  pairingCodeExpiresAt?: string
  reconnectAttempts: number
  lastDisconnectReason?: string
  hasStoredCredentials: boolean
  qrExpired?: boolean
}

// ── Blank form state ──────────────────────────────────────────────────────────

export interface FormState {
  reportType: string
  scope: string
  scheduleCron: string
  isCustomCron: boolean
  customCron: string
  timezone: string
}
