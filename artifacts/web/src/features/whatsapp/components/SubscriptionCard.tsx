import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { Badge } from '@/components/ui/badge'
import { Clock, Pencil, Trash2 } from 'lucide-react'
import type { Subscription, FormState } from '../types'
import { REPORT_TYPES, formFromSub } from '../constants'
import { SubscriptionForm } from './SubscriptionForm'
import { DeliveryLogPanel } from './DeliveryLogPanel'

// ── Subscription card (existing subscription row) ─────────────────────────────

export interface SubscriptionCardProps {
  sub: Subscription
  onDelete: (id: string) => void
  onToggle: (id: string, enabled: boolean) => void
  onSaveEdit: (id: string, form: FormState) => void
  isDeleting: boolean
  isToggling: boolean
  isSavingEdit: boolean
  editError: string | null
}

export function SubscriptionCard({
  sub,
  onDelete,
  onToggle,
  onSaveEdit,
  isDeleting,
  isToggling,
  isSavingEdit,
  editError,
}: SubscriptionCardProps) {
  const [expanded, setExpanded] = useState(false)
  const [editMode, setEditMode] = useState(false)

  return (
    <div className="border border-border rounded-lg overflow-hidden">
      {/* Header row */}
      <div className="flex items-center justify-between px-3 py-2.5 bg-muted/20">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium">
              {REPORT_TYPES.find((r) => r.value === sub.reportType)?.label ?? sub.reportType}
            </span>
            <Badge variant={sub.enabled ? 'default' : 'secondary'} className="text-xs">
              {sub.enabled ? 'Active' : 'Paused'}
            </Badge>
          </div>
          <div className="text-xs text-muted-foreground flex items-center gap-1 mt-0.5">
            <Clock className="w-3 h-3" />
            {sub.scheduleHuman} · {sub.scope}
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0 ml-2">
          <Switch
            checked={sub.enabled}
            disabled={isToggling}
            onCheckedChange={(checked) => onToggle(sub.id, checked)}
          />
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7"
            onClick={() => { setEditMode((e) => !e); setExpanded(true) }}
          >
            <Pencil className="w-3.5 h-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7"
            onClick={() => setExpanded((e) => !e)}
          >
            <Clock className="w-3.5 h-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7 text-destructive hover:text-destructive"
            disabled={isDeleting}
            onClick={() => onDelete(sub.id)}
          >
            <Trash2 className="w-3.5 h-3.5" />
          </Button>
        </div>
      </div>

      {/* Expanded section */}
      {expanded && (
        <div className="px-3 py-3 border-t border-border space-y-3">
          {editMode ? (
            <>
              <p className="text-xs font-medium text-muted-foreground">Edit subscription</p>
              <SubscriptionForm
                initial={formFromSub(sub)}
                submitLabel="Save Changes"
                onSubmit={(form) => onSaveEdit(sub.id, form)}
                onCancel={() => setEditMode(false)}
                isPending={isSavingEdit}
                error={editError}
                success={null}
              />
            </>
          ) : (
            <>
              <p className="text-xs font-medium text-muted-foreground">
                Last 5 deliveries
              </p>
              <DeliveryLogPanel subscriptionId={sub.id} />
            </>
          )}
        </div>
      )}
    </div>
  )
}
