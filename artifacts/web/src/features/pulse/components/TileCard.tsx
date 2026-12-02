import { useState } from "react";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Separator } from "@/components/ui/separator";
import {
  Calendar,
  Zap,
  ChevronDown,
  ChevronUp,
  Sparkles,
  RefreshCw,
  Clock,
  Pencil,
  Trash2,
  FlaskConical,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { motion, AnimatePresence } from "framer-motion";
import type { ReportTile, BacktestResult } from "../types";
import { backtestTile } from "../api";
import { CadenceChip } from "./CadenceChip";
import { ThresholdChip, extractThreshold } from "./ThresholdChip";
import { EditPanel } from "./EditPanel";
import { DeliveryPanel } from "./DeliveryPanel";

// ─── TileCard ─────────────────────────────────────────────────────────────────

export function TileCard({
  tile,
  onToggle,
  onDelete,
  onUpdate,
}: {
  tile: ReportTile;
  onToggle: (id: string, enabled: boolean) => void;
  onDelete: (id: string) => void;
  onUpdate: (id: string, patch: Partial<ReportTile>) => Promise<void>;
}) {
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isBacktesting, setIsBacktesting] = useState(false);
  const [backtestResult, setBacktestResult] = useState<BacktestResult | null>(null);
  const [backtestError, setBacktestError] = useState<string | null>(null);

  async function handleSave(patch: Partial<ReportTile>) {
    setIsSaving(true);
    try {
      await onUpdate(tile.id, patch);
      setEditing(false);
      setBacktestResult(null); // clear stale result after edit
    } finally {
      setIsSaving(false);
    }
  }

  async function handleBacktest() {
    setIsBacktesting(true);
    setBacktestResult(null);
    setBacktestError(null);
    try {
      const result = await backtestTile(tile.id);
      setBacktestResult(result);
    } catch {
      setBacktestError("Backtest failed — make sure the fire condition has a numeric threshold.");
    } finally {
      setIsBacktesting(false);
    }
  }

  const threshold = extractThreshold(tile.fireCondition);

  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.96 }}
      transition={{ duration: 0.2 }}
    >
      <Card className={cn("transition-all", tile.status === "disabled" && "opacity-60")}>
        <CardHeader className="pb-3">
          <div className="flex items-start justify-between gap-3">
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 flex-wrap mb-1">
                {!tile.agentGenerated && (
                  <Badge variant="outline" className="text-[10px] px-1.5 py-0 font-mono shrink-0">
                    {tile.id}
                  </Badge>
                )}
                {tile.agentGenerated && (
                  <Badge variant="outline" className="text-[10px] px-1.5 py-0 text-violet-400 border-violet-400/40 bg-violet-500/10 shrink-0">
                    <Sparkles className="w-2.5 h-2.5 mr-1" />
                    AI
                  </Badge>
                )}
                {tile.pendingSchedule && (
                  <Badge variant="outline" className="text-[10px] px-1.5 py-0 text-amber-400 border-amber-400/40 bg-amber-500/10 shrink-0">
                    <Clock className="w-2.5 h-2.5 mr-1" />
                    Pending schedule
                  </Badge>
                )}
                <CadenceChip cadence={tile.cadence} />
              </div>
              <CardTitle className="text-base leading-tight">{tile.name}</CardTitle>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <Button
                variant="ghost"
                size="icon"
                className={cn("h-7 w-7", editing ? "text-primary" : "text-muted-foreground hover:text-foreground")}
                onClick={() => setEditing((v) => !v)}
                aria-label={editing ? "Close editor" : `Edit ${tile.name}`}
              >
                <Pencil className="w-3.5 h-3.5" />
              </Button>
              <Switch
                checked={tile.status === "enabled"}
                onCheckedChange={(v) => onToggle(tile.id, v)}
                aria-label={`Toggle ${tile.name}`}
              />
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7 text-muted-foreground hover:text-destructive"
                onClick={() => onDelete(tile.id)}
              >
                <Trash2 className="w-3.5 h-3.5" />
              </Button>
            </div>
          </div>
          <CardDescription className="text-xs leading-relaxed">{tile.shortDescription}</CardDescription>
        </CardHeader>

        <CardContent className="pt-0 space-y-3">
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Calendar className="w-3 h-3 shrink-0" />
            <span>{tile.scheduleDescription}</span>
          </div>

          {/* Threshold chip on card face */}
          {threshold !== null && !editing && (
            <ThresholdChip
              fireCondition={tile.fireCondition}
              onSave={(newCondition) => onUpdate(tile.id, { fireCondition: newCondition })}
            />
          )}

          <div>
            <p className="text-xs font-medium text-muted-foreground mb-1.5">Metrics</p>
            <div className="flex flex-wrap gap-1.5">
              {tile.metrics.map((m) => (
                <span key={m.metricName} className="text-[11px] bg-muted/50 rounded px-2 py-0.5 text-foreground">
                  {m.displayLabel}
                </span>
              ))}
            </div>
          </div>

          <button
            className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors w-full text-left"
            onClick={() => setExpanded((v) => !v)}
          >
            <Zap className="w-3 h-3" />
            Fire rule
            {expanded ? <ChevronUp className="w-3 h-3 ml-auto" /> : <ChevronDown className="w-3 h-3 ml-auto" />}
          </button>

          <AnimatePresence>
            {expanded && (
              <motion.div
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: "auto" }}
                exit={{ opacity: 0, height: 0 }}
                transition={{ duration: 0.18 }}
                className="overflow-hidden"
              >
                <div className="rounded-md bg-muted/30 border border-border/50 p-3 space-y-2 text-xs">
                  <div>
                    <span className="text-muted-foreground">Trigger: </span>
                    <span className="text-foreground">{tile.triggerRule}</span>
                  </div>
                  <Separator className="opacity-50" />
                  <div>
                    <span className="text-muted-foreground">Fire when: </span>
                    <span className="text-foreground">{tile.fireCondition}</span>
                  </div>
                  <div>
                    <span className="text-muted-foreground">Grain: </span>
                    <span className="font-mono text-foreground">{tile.grain}</span>
                  </div>

                  {/* Backtest button — only shown when there's a numeric threshold */}
                  {threshold !== null && (
                    <>
                      <Separator className="opacity-50" />
                      <div className="space-y-2">
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-6 text-[11px] gap-1.5 w-full"
                          onClick={handleBacktest}
                          disabled={isBacktesting}
                        >
                          {isBacktesting
                            ? <RefreshCw className="w-3 h-3 animate-spin" />
                            : <FlaskConical className="w-3 h-3" />}
                          {isBacktesting ? "Running backtest…" : "Backtest ▸  How often would this fire?"}
                        </Button>

                        {backtestError && (
                          <p className="text-destructive text-[10px]">{backtestError}</p>
                        )}

                        {backtestResult && (
                          <motion.div
                            initial={{ opacity: 0, y: 4 }}
                            animate={{ opacity: 1, y: 0 }}
                            className="rounded bg-amber-500/10 border border-amber-500/20 p-2.5 space-y-1.5"
                          >
                            <p className="font-semibold text-amber-400 text-[11px]">
                              Would have fired {backtestResult.firedCount} time{backtestResult.firedCount !== 1 ? "s" : ""} in the last 30 days
                            </p>
                            {backtestResult.dates.length > 0 && (
                              <p className="text-muted-foreground text-[10px] leading-relaxed">
                                {backtestResult.dates.map((d) => new Date(d).toLocaleDateString("en-IN", { day: "numeric", month: "short" })).join(" · ")}
                              </p>
                            )}
                            <p className="text-muted-foreground text-[10px]">
                              Threshold: {backtestResult.threshold}% below curve
                            </p>
                          </motion.div>
                        )}
                      </div>
                    </>
                  )}
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          {/* Inline edit panel */}
          <AnimatePresence>
            {editing && (
              <EditPanel
                tile={tile}
                onSave={handleSave}
                onCancel={() => setEditing(false)}
                isSaving={isSaving}
              />
            )}
          </AnimatePresence>

          {/* Delivery controls — channel subscriptions for schedulable pulses.
              tile.reportType is server-owned (derived from the immutable
              registry, never the editable display name); agent tiles get null. */}
          {tile.reportType && tile.status === "enabled" && !editing && (
            <DeliveryPanel reportType={tile.reportType} />
          )}
        </CardContent>
      </Card>
    </motion.div>
  );
}

// ─── Skeleton card ────────────────────────────────────────────────────────────

export function SkeletonCard() {
  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.96 }}
      transition={{ duration: 0.2 }}
    >
      <Card className="border-dashed border-violet-400/30 bg-violet-500/5">
        <CardHeader className="pb-3">
          <div className="flex items-start justify-between gap-3">
            <div className="flex-1 space-y-2">
              <Skeleton className="h-4 w-24 rounded-full" />
              <Skeleton className="h-5 w-40" />
            </div>
            <Skeleton className="h-6 w-16 rounded-full shrink-0" />
          </div>
          <Skeleton className="h-3 w-full mt-1" />
          <Skeleton className="h-3 w-3/4" />
        </CardHeader>
        <CardContent className="pt-0 space-y-3">
          <Skeleton className="h-3 w-32" />
          <div className="flex gap-1.5">
            <Skeleton className="h-5 w-16 rounded" />
            <Skeleton className="h-5 w-20 rounded" />
          </div>
          <div className="flex items-center gap-1.5 text-xs text-violet-400 animate-pulse">
            <Sparkles className="w-3 h-3" />
            <span>Generating metric…</span>
          </div>
        </CardContent>
      </Card>
    </motion.div>
  );
}
