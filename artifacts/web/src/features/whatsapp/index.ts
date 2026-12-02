// WhatsApp feature — public surface
//
// WhatsAppSetupPage and the Subscriptions page were removed in the v2
// redesign: setup folded into Channels, and pulses now own "who receives
// what". Both routes redirect to /channels.
export { default as ChannelsPage } from './pages/Channels'
export type { WAStatus, GroupInfo, Subscription, DeliveryLog, FormState } from './types'
export { useWAStatus } from './hooks/useWAStatus'
export { useCountdown, useAge } from './hooks/useTimers'
export { ConnectionDiagnosticsPanel } from './components/ConnectionDiagnosticsPanel'
export { LinkDevicePanel } from './components/LinkDevicePanel'
export { TestMessagePanel } from './components/TestMessagePanel'
export { AlertTestPanel } from './components/AlertTestPanel'
export { StatusDot } from './components/StatusDot'
export { fetchWAStatus, fetchGroups, fetchSubscriptions } from './api'
