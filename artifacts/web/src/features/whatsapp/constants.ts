import type { FormState, Subscription } from './types'

// ── Constants ─────────────────────────────────────────────────────────────────

// One entry per registry pulse — codes match the server-side registry-derived
// mapping (legacy codes preserved, new codes follow R<n>_<NAME_SLUG>).
export const REPORT_TYPES = [
  { value: 'R1_MORNING', label: 'R1 — Morning Pulse (daily overview)' },
  { value: 'R2_TRADING_ALERT', label: 'R2 — Trading Alert' },
  { value: 'R3_CLOSE_OF_DAY', label: 'R3 — Close of Day' },
  { value: 'R4_WEEKLY', label: 'R4 — Weekly Summary' },
  { value: 'R5_STOCK_CASH', label: 'R5 — Stock & Cash Report' },
  { value: 'R6_DROP_PERFORMANCE', label: 'R6 — Drop Performance' },
  { value: 'R7_CAMPAIGN_RESULT', label: 'R7 — Campaign Result' },
]

export const SCHEDULE_PRESETS = [
  { label: '7:30 AM daily', cron: '30 7 * * *' },
  { label: '8:00 AM Mon', cron: '0 8 * * 1' },
  { label: '8:00 AM daily', cron: '0 8 * * *' },
  { label: '9:00 AM daily', cron: '0 9 * * *' },
]

export const TIMEZONES = [
  { value: 'Asia/Kolkata', label: 'IST (Asia/Kolkata)' },
  { value: 'UTC', label: 'UTC' },
  { value: 'America/New_York', label: 'Eastern (America/New_York)' },
]

export const SCOPE_OPTIONS = [
  { value: 'network', label: 'Network (all stores)' },
  { value: 'store:s1', label: 'Store: S1' },
  { value: 'store:s2', label: 'Store: S2' },
  { value: 'store:s3', label: 'Store: S3' },
  { value: 'store:s4', label: 'Store: S4' },
  { value: 'store:s5', label: 'Store: S5' },
]

// ── Status helpers ────────────────────────────────────────────────────────────

export function statusColor(status: string) {
  switch (status) {
    case 'sent': return 'bg-green-100 text-green-700'
    case 'failed': return 'bg-red-100 text-red-700'
    case 'skipped_stale': return 'bg-amber-100 text-amber-700'
    case 'skipped_suppressed': return 'bg-slate-100 text-slate-600'
    default: return 'bg-slate-100 text-slate-600'
  }
}

export function statusLabel(status: string) {
  switch (status) {
    case 'sent': return 'Sent'
    case 'failed': return 'Failed'
    case 'skipped_stale': return 'Stale'
    case 'skipped_suppressed': return 'Suppressed'
    default: return status
  }
}

// ── Form defaults ─────────────────────────────────────────────────────────────

export const DEFAULT_FORM: FormState = {
  reportType: 'R1_MORNING',
  scope: 'network',
  scheduleCron: '30 7 * * *',
  isCustomCron: false,
  customCron: '',
  timezone: 'Asia/Kolkata',
}

export function formFromSub(sub: Subscription): FormState {
  const preset = SCHEDULE_PRESETS.find((p) => p.cron === sub.scheduleCron)
  return {
    reportType: sub.reportType,
    scope: sub.scope,
    scheduleCron: preset ? sub.scheduleCron : '',
    isCustomCron: !preset,
    customCron: preset ? '' : sub.scheduleCron,
    timezone: sub.timezone,
  }
}
