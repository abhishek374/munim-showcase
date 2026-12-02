import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Label } from '@/components/ui/label'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { CheckCircle2, Send, AlertCircle, X } from 'lucide-react'
import type { FormState } from '../types'
import { REPORT_TYPES, SCHEDULE_PRESETS, TIMEZONES, SCOPE_OPTIONS } from '../constants'

// ── Subscription form (shared between add & edit) ─────────────────────────────

export interface SubscriptionFormProps {
  initial: FormState
  submitLabel: string
  onSubmit: (form: FormState) => void
  onCancel?: () => void
  isPending: boolean
  error: string | null
  success: string | null
}

export function SubscriptionForm({
  initial,
  submitLabel,
  onSubmit,
  onCancel,
  isPending,
  error,
  success,
}: SubscriptionFormProps) {
  const [form, setForm] = useState<FormState>(initial)

  function update(patch: Partial<FormState>) {
    setForm((f) => ({ ...f, ...patch }))
  }

  return (
    <div className="space-y-4">
      {/* Report Type */}
      <div className="space-y-1.5">
        <Label className="text-xs font-medium">Report Type</Label>
        <Select value={form.reportType} onValueChange={(v) => update({ reportType: v })}>
          <SelectTrigger className="h-9">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {REPORT_TYPES.map((r) => (
              <SelectItem key={r.value} value={r.value}>{r.label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {/* Scope */}
      <div className="space-y-1.5">
        <Label className="text-xs font-medium">Scope</Label>
        <Select value={form.scope} onValueChange={(v) => update({ scope: v })}>
          <SelectTrigger className="h-9">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {SCOPE_OPTIONS.map((s) => (
              <SelectItem key={s.value} value={s.value}>{s.label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {/* Schedule */}
      <div className="space-y-1.5">
        <Label className="text-xs font-medium">Schedule</Label>
        <div className="flex flex-wrap gap-2">
          {SCHEDULE_PRESETS.map((preset) => (
            <button
              key={preset.cron}
              type="button"
              onClick={() => update({ scheduleCron: preset.cron, isCustomCron: false })}
              className={`px-3 py-1.5 text-xs rounded-md border transition-colors ${
                !form.isCustomCron && form.scheduleCron === preset.cron
                  ? 'border-primary bg-primary text-primary-foreground'
                  : 'border-border hover:border-primary/40'
              }`}
            >
              {preset.label}
            </button>
          ))}
          <button
            type="button"
            onClick={() => update({ isCustomCron: true })}
            className={`px-3 py-1.5 text-xs rounded-md border transition-colors ${
              form.isCustomCron
                ? 'border-primary bg-primary text-primary-foreground'
                : 'border-border hover:border-primary/40'
            }`}
          >
            Custom cron
          </button>
        </div>
        {form.isCustomCron && (
          <Input
            className="h-8 text-xs font-mono mt-1"
            placeholder="30 7 * * * (min hour dom mon dow)"
            value={form.customCron}
            onChange={(e) => update({ customCron: e.target.value })}
          />
        )}
      </div>

      {/* Timezone */}
      <div className="space-y-1.5">
        <Label className="text-xs font-medium">Timezone</Label>
        <Select value={form.timezone} onValueChange={(v) => update({ timezone: v })}>
          <SelectTrigger className="h-9">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {TIMEZONES.map((tz) => (
              <SelectItem key={tz.value} value={tz.value}>{tz.label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {error && (
        <div className="flex items-start gap-2 text-destructive text-xs p-3 bg-destructive/5 rounded-md">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {success && (
        <div className="flex items-center gap-2 text-green-600 text-xs p-3 bg-green-50 rounded-md">
          <CheckCircle2 className="w-4 h-4" />
          <span>{success}</span>
        </div>
      )}

      <div className="flex gap-2">
        <Button
          className="flex-1"
          onClick={() => onSubmit({ ...form })}
          disabled={isPending || (form.isCustomCron && !form.customCron.trim())}
        >
          {isPending ? (
            <><Spinner className="w-4 h-4 mr-2" />Saving…</>
          ) : (
            <><Send className="w-4 h-4 mr-2" />{submitLabel}</>
          )}
        </Button>
        {onCancel && (
          <Button variant="outline" onClick={onCancel} disabled={isPending}>
            <X className="w-4 h-4" />
          </Button>
        )}
      </div>
    </div>
  )
}
