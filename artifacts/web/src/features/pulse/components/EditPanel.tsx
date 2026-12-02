import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Check, X, RefreshCw } from "lucide-react";
import { motion } from "framer-motion";
import type { ReportTile } from "../types";
import { extractThreshold } from "./ThresholdChip";

export const CADENCE_OPTIONS = ["daily", "weekly", "exception", "bi-weekly", "post-event"];

// ─── Edit Panel ───────────────────────────────────────────────────────────────

interface EditPanelProps {
  tile: ReportTile;
  onSave: (patch: Partial<ReportTile>) => void;
  onCancel: () => void;
  isSaving: boolean;
}

export function EditPanel({ tile, onSave, onCancel, isSaving }: EditPanelProps) {
  const [name, setName] = useState(tile.name);
  const [cadence, setCadence] = useState(tile.cadence);
  const [scheduleDescription, setScheduleDescription] = useState(tile.scheduleDescription);
  const [triggerRule, setTriggerRule] = useState(tile.triggerRule);
  const [fireCondition, setFireCondition] = useState(tile.fireCondition);
  const [grain, setGrain] = useState(tile.grain);

  const hasChanges =
    name !== tile.name ||
    cadence !== tile.cadence ||
    scheduleDescription !== tile.scheduleDescription ||
    triggerRule !== tile.triggerRule ||
    fireCondition !== tile.fireCondition ||
    grain !== tile.grain;

  function handleSave() {
    onSave({ name, cadence, scheduleDescription, triggerRule, fireCondition, grain });
  }

  return (
    <motion.div
      initial={{ opacity: 0, height: 0 }}
      animate={{ opacity: 1, height: "auto" }}
      exit={{ opacity: 0, height: 0 }}
      transition={{ duration: 0.2 }}
      className="overflow-hidden"
    >
      <div className="border-t border-primary/20 mt-3 pt-3 space-y-3">
        <p className="text-[10px] font-semibold text-primary uppercase tracking-wide">Edit tile</p>

        <div className="space-y-2">
          <label className="text-[11px] text-muted-foreground font-medium">Name</label>
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="h-7 text-xs"
          />
        </div>

        <div className="space-y-2">
          <label className="text-[11px] text-muted-foreground font-medium">Cadence</label>
          <select
            value={cadence}
            onChange={(e) => setCadence(e.target.value)}
            className="w-full h-7 text-xs rounded-md border border-input bg-background px-2 text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
          >
            {CADENCE_OPTIONS.map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
        </div>

        <div className="space-y-2">
          <label className="text-[11px] text-muted-foreground font-medium">Schedule description</label>
          <Input
            value={scheduleDescription}
            onChange={(e) => setScheduleDescription(e.target.value)}
            className="h-7 text-xs"
          />
        </div>

        <div className="space-y-2">
          <label className="text-[11px] text-muted-foreground font-medium">Trigger rule</label>
          <Input
            value={triggerRule}
            onChange={(e) => setTriggerRule(e.target.value)}
            className="h-7 text-xs"
          />
        </div>

        <div className="space-y-2">
          <label className="text-[11px] text-muted-foreground font-medium">Fire condition</label>
          <Input
            value={fireCondition}
            onChange={(e) => setFireCondition(e.target.value)}
            className="h-7 text-xs"
          />
          {extractThreshold(fireCondition) !== null && (
            <p className="text-[10px] text-muted-foreground">
              Threshold detected: <span className="text-amber-400 font-mono">{extractThreshold(fireCondition)}%</span> — also editable as chip on card face
            </p>
          )}
        </div>

        <div className="space-y-2">
          <label className="text-[11px] text-muted-foreground font-medium">Grain</label>
          <Input
            value={grain}
            onChange={(e) => setGrain(e.target.value)}
            className="h-7 text-xs font-mono"
          />
        </div>

        <div className="flex gap-2 pt-1">
          <Button
            size="sm"
            className="flex-1 h-7 text-xs gap-1"
            onClick={handleSave}
            disabled={!hasChanges || isSaving}
          >
            {isSaving ? <RefreshCw className="w-3 h-3 animate-spin" /> : <Check className="w-3 h-3" />}
            Save
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="flex-1 h-7 text-xs gap-1"
            onClick={onCancel}
            disabled={isSaving}
          >
            <X className="w-3 h-3" />
            Cancel
          </Button>
        </div>
      </div>
    </motion.div>
  );
}
