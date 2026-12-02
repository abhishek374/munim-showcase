import { useState, useCallback } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { AlertCircle, Plus, Sparkles, Check } from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";
import { PageHeader } from "@/components/PageHeader";
import type { ReportTile, GeneratedSpec } from "../types";
import { fetchTiles, updateTile, deleteTile, addTile } from "../api";
import { TileCard, SkeletonCard } from "../components/TileCard";
import { AgentDrawer } from "../components/AgentDrawer";

// ─── Toast ────────────────────────────────────────────────────────────────────

function AddSuccessToast({ visible }: { visible: boolean }) {
  return (
    <AnimatePresence>
      {visible && (
        <motion.div
          className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50"
          initial={{ opacity: 0, y: 16 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: 16 }}
          transition={{ duration: 0.2 }}
        >
          <div className="flex items-center gap-2 bg-sidebar border border-border rounded-lg px-4 py-2.5 shadow-lg text-sm">
            <Check className="w-4 h-4 text-emerald-400" />
            <span>Metric added — pending schedule</span>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

// ─── Main page ────────────────────────────────────────────────────────────────

export default function PulseConfig() {
  const qc = useQueryClient();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [showAddToast, setShowAddToast] = useState(false);

  const { data: tiles, isLoading, isError } = useQuery({
    queryKey: ["pulse-config"],
    queryFn: fetchTiles,
  });

  const toggleMutation = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      updateTile(id, { status: enabled ? "enabled" : "disabled" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["pulse-config"] }),
  });

  const deleteMutation = useMutation({
    mutationFn: deleteTile,
    onSuccess: () => qc.invalidateQueries({ queryKey: ["pulse-config"] }),
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: Partial<ReportTile> }) => updateTile(id, patch),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["pulse-config"] }),
  });

  const addMutation = useMutation({
    mutationFn: (spec: GeneratedSpec) =>
      addTile({
        name: spec.name,
        shortDescription: spec.shortDescription,
        cadence: spec.cadence as ReportTile["cadence"],
        scheduleDescription: spec.scheduleDescription,
        triggerRule: spec.triggerRule,
        fireCondition: spec.fireCondition,
        metrics: spec.metrics,
        vizType: spec.vizType,
        grain: spec.grain,
        status: "enabled",
        priorityOrder: 99,
        agentGenerated: true,
        pendingSchedule: true,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["pulse-config"] });
      setShowAddToast(true);
      setTimeout(() => setShowAddToast(false), 3000);
    },
  });

  const handleUpdate = useCallback(
    async (id: string, patch: Partial<ReportTile>) => {
      await updateMutation.mutateAsync({ id, patch });
    },
    [updateMutation]
  );

  const presetTiles = tiles?.filter((t) => !t.agentGenerated) ?? [];
  const agentTiles = tiles?.filter((t) => t.agentGenerated) ?? [];

  const enabledCount = tiles?.filter((t) => t.status === "enabled").length ?? 0;

  return (
    <div className="p-8 max-w-7xl mx-auto w-full space-y-8">
      {/* Header */}
      <div className="flex items-start justify-between gap-4">
        <div>
          <PageHeader
            index="06"
            section="Pulse & Notifications"
            title="Pulse Config"
            subtitle={tiles
              ? `Configure which metrics fire, when, and under what conditions. ${enabledCount} of ${tiles.length} active.`
              : "Configure which metrics fire, when they fire, and what conditions trigger an alert."
            }
          />
        </div>
        <Button onClick={() => setDrawerOpen(true)} className="gap-2 shrink-0">
          <Plus className="w-4 h-4" />
          Add metric
        </Button>
      </div>

      {isError && (
        <div className="flex items-center gap-2 bg-destructive/10 border border-destructive/30 rounded-md p-4 text-sm text-destructive">
          <AlertCircle className="w-4 h-4 shrink-0" />
          Failed to load pulse configuration. Check API server is running.
        </div>
      )}

      {isLoading && (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} className="h-52 rounded-lg" />
          ))}
        </div>
      )}

      {tiles && (
        <>
          {/* Preset report types */}
          <section>
            <div className="flex items-center gap-2 mb-4">
              <h2 className="text-lg font-semibold">Preset Report Types</h2>
              <Badge variant="secondary" className="text-xs">{presetTiles.length}</Badge>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              <AnimatePresence>
                {presetTiles.map((tile) => (
                  <TileCard
                    key={tile.id}
                    tile={tile}
                    onToggle={(id, enabled) => toggleMutation.mutate({ id, enabled })}
                    onDelete={(id) => deleteMutation.mutate(id)}
                    onUpdate={handleUpdate}
                  />
                ))}
              </AnimatePresence>
            </div>
          </section>

          {/* Agent-generated tiles */}
          <section>
            <div className="flex items-center gap-2 mb-4">
              <h2 className="text-lg font-semibold">AI-Generated Metrics</h2>
              <Badge variant="secondary" className="text-xs">{agentTiles.length + (addMutation.isPending ? 1 : 0)}</Badge>
              <Badge variant="outline" className="text-[10px] text-violet-400 border-violet-400/40 bg-violet-500/10 gap-1">
                <Sparkles className="w-2.5 h-2.5" />
                Agent
              </Badge>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              <AnimatePresence>
                {agentTiles.map((tile) => (
                  <TileCard
                    key={tile.id}
                    tile={tile}
                    onToggle={(id, enabled) => toggleMutation.mutate({ id, enabled })}
                    onDelete={(id) => deleteMutation.mutate(id)}
                    onUpdate={handleUpdate}
                  />
                ))}
                {addMutation.isPending && <SkeletonCard key="__pending" />}
              </AnimatePresence>
            </div>

            {agentTiles.length === 0 && !addMutation.isPending && (
              <div className="rounded-lg border border-dashed border-border p-8 text-center space-y-2">
                <Sparkles className="w-6 h-6 text-muted-foreground mx-auto" />
                <p className="text-sm font-medium text-muted-foreground">No AI-generated metrics yet</p>
                <p className="text-xs text-muted-foreground">
                  Click "Add metric" and describe the report you want — the AI agent will build it.
                </p>
                <Button variant="outline" size="sm" className="mt-2 gap-1.5" onClick={() => setDrawerOpen(true)}>
                  <Plus className="w-3.5 h-3.5" />
                  Add your first metric
                </Button>
              </div>
            )}
          </section>
        </>
      )}

      {/* Semantic layer note */}
      <div className="rounded-lg bg-muted/30 border border-border/50 p-4 text-xs text-muted-foreground">
        <span className="font-medium text-foreground">Semantic layer: </span>
        8 tables · 8 named joins · 20 pre-defined metrics — the AI agent uses this dictionary to build every tile.
        Covers orders, order_lines, products, stores, drops, campaigns, hourly_billing, inventory_snapshot.
      </div>

      <AgentDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        onAccept={(spec) => {
          addMutation.mutate(spec);
        }}
      />

      <AddSuccessToast visible={showAddToast} />
    </div>
  );
}
