import { useState, useRef, useEffect } from "react";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  AlertCircle,
  Calendar,
  ChevronDown,
  ChevronUp,
  Sparkles,
  Check,
  X,
  RefreshCw,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { motion, AnimatePresence } from "framer-motion";
import type { GeneratedSpec, AgentResponse } from "../types";
import { runAgent } from "../api";
import { CadenceChip } from "./CadenceChip";
import { PreviewChart } from "./PreviewChart";

// ─── Agent Drawer ─────────────────────────────────────────────────────────────

/**
 * The report-draft drawer. Two ways in: a typed prompt (the /pulse-agent regex
 * route — the fallback), or a draft Ask's draft_pulse already made
 * (`initialDraft`, agent write-tools spec §3.2 step 4): that one is previewed
 * as is — real numbers, no prompt — and Accept hands it back to the caller.
 */
export function AgentDrawer({
  open,
  onClose,
  onAccept,
  initialDraft,
  acceptLabel,
}: {
  open: boolean;
  onClose: () => void;
  onAccept: (spec: GeneratedSpec) => void;
  initialDraft?: GeneratedSpec;
  acceptLabel?: string;
}) {
  const [prompt, setPrompt] = useState("");
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<AgentResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reasoningOpen, setReasoningOpen] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // A draft carried from Ask: preview it as is — no prompt, no regex route.
  useEffect(() => {
    if (open && initialDraft) setResult({ spec: initialDraft, confidence: "high" });
  }, [open, initialDraft]);

  useEffect(() => {
    if (open) {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => textareaRef.current?.focus());
      });
    }
  }, [open]);

  async function handleSubmit() {
    if (!prompt.trim()) return;
    setLoading(true);
    setResult(null);
    setError(null);
    try {
      const data = await runAgent(prompt);
      setResult(data);
    } catch {
      setError("Agent couldn't process that prompt. Try rephrasing.");
    } finally {
      setLoading(false);
    }
  }

  function handleAccept() {
    if (!result) return;
    onAccept(result.spec);
    setPrompt("");
    setResult(null);
    onClose();
  }

  function handleReject() {
    setResult(null);
  }

  return (
    <AnimatePresence>
      {open && (
        <>
          {/* Backdrop */}
          <motion.div
            className="fixed inset-0 bg-black/40 z-40"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={onClose}
          />

          {/* Drawer */}
          <motion.div
            className="fixed right-0 top-0 bottom-0 w-full max-w-[520px] bg-sidebar border-l border-border z-50 flex flex-col overflow-hidden"
            initial={{ x: "100%" }}
            animate={{ x: 0 }}
            exit={{ x: "100%" }}
            transition={{ type: "spring", damping: 30, stiffness: 300 }}
          >
            {/* Header */}
            <div className="flex items-center justify-between p-6 border-b border-border shrink-0">
              <div className="flex items-center gap-2">
                <div className="w-7 h-7 rounded bg-primary/20 flex items-center justify-center">
                  <Sparkles className="w-4 h-4 text-primary" />
                </div>
                <div>
                  <h2 className="font-semibold text-sm">{initialDraft ? "Pulse card draft" : "Add Metric with AI"}</h2>
                  <p className="text-xs text-muted-foreground">
                    {initialDraft ? "Drafted by Ask Munim — previewed with real numbers" : "Describe the report you want"}
                  </p>
                </div>
              </div>
              <Button variant="ghost" size="icon" className="h-8 w-8" onClick={onClose}>
                <X className="w-4 h-4" />
              </Button>
            </div>

            {/* Body */}
            <div className="flex-1 overflow-y-auto p-6 space-y-6">
              {!initialDraft && (
              <>
              {/* Prompt box */}
              <div className="space-y-2">
                <label className="text-xs font-medium text-muted-foreground">What metric or report do you want?</label>
                <Textarea
                  ref={textareaRef}
                  placeholder="e.g. Show me hourly pacing vs the expected curve for today's trading window"
                  className="resize-none min-h-[88px] text-sm"
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) handleSubmit();
                  }}
                />
                <div className="flex items-center justify-between">
                  <span className="text-[11px] text-muted-foreground">⌘↵ to submit</span>
                  <Button size="sm" onClick={handleSubmit} disabled={loading || !prompt.trim()} className="gap-1.5">
                    {loading ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                    {loading ? "Thinking…" : "Generate"}
                  </Button>
                </div>
              </div>

              {/* Example prompts */}
              {!result && !loading && (
                <div className="space-y-2">
                  <p className="text-xs font-medium text-muted-foreground">Try asking about</p>
                  <div className="flex flex-wrap gap-1.5">
                    {[
                      "Hourly pacing vs curve",
                      "Dead stock by store",
                      "Drop sell-through tracker",
                      "Category performance this week",
                      "Campaign ROI attribution",
                      "Phone capture rate by store",
                    ].map((ex) => (
                      <button
                        key={ex}
                        className="text-[11px] bg-muted/50 hover:bg-muted rounded-full px-2.5 py-1 text-muted-foreground hover:text-foreground transition-colors"
                        onClick={() => setPrompt(ex)}
                      >
                        {ex}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              </>
              )}

              {/* Error */}
              {error && (
                <div className="flex items-start gap-2 bg-destructive/10 border border-destructive/30 rounded-md p-3 text-xs text-destructive">
                  <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                  {error}
                </div>
              )}

              {/* Result */}
              {result && (
                <motion.div
                  className="space-y-4"
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.2 }}
                >
                  {/* Preview tile */}
                  <Card className="border-primary/30 bg-primary/5">
                    <CardHeader className="pb-3">
                      <div className="flex items-center gap-2 flex-wrap mb-1">
                        <Badge
                          variant="outline"
                          className={cn(
                            "text-[10px] px-1.5 py-0",
                            result.confidence === "high"
                              ? "text-emerald-400 border-emerald-400/40 bg-emerald-500/10"
                              : "text-amber-400 border-amber-400/40 bg-amber-500/10"
                          )}
                        >
                          {initialDraft ? "✓ drafted from your question" : result.confidence === "high" ? "✓ high confidence" : "⚠ low confidence — refine prompt"}
                        </Badge>
                        <CadenceChip cadence={result.spec.cadence} />
                      </div>
                      <CardTitle className="text-base">{result.spec.name}</CardTitle>
                      <CardDescription className="text-xs">{result.spec.shortDescription}</CardDescription>
                    </CardHeader>
                    <CardContent className="pt-0 space-y-4">
                      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                        <Calendar className="w-3 h-3 shrink-0" />
                        {result.spec.scheduleDescription}
                      </div>

                      <div>
                        <p className="text-xs font-medium text-muted-foreground mb-1.5">Metrics</p>
                        <div className="flex flex-wrap gap-1.5">
                          {result.spec.metrics.map((m) => (
                            <span key={m.metricName} className="text-[11px] bg-muted/50 rounded px-2 py-0.5">
                              {m.displayLabel}
                            </span>
                          ))}
                        </div>
                      </div>

                      {/* Preview viz */}
                      {result.spec.previewData && (
                        <div>
                          <p className="text-xs font-medium text-muted-foreground mb-2">Preview</p>
                          <div className="rounded-md bg-muted/20 border border-border/40 p-3">
                            <PreviewChart tile={result.spec} previewData={result.spec.previewData} />
                          </div>
                        </div>
                      )}

                      {/* Agent reasoning collapsible */}
                      {result.spec.agentReasoning && (
                      <div>
                        <button
                          className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
                          onClick={() => setReasoningOpen((v) => !v)}
                        >
                          <Sparkles className="w-3 h-3" />
                          Agent reasoning
                          {reasoningOpen ? <ChevronUp className="w-3 h-3 ml-1" /> : <ChevronDown className="w-3 h-3 ml-1" />}
                        </button>
                        <AnimatePresence>
                          {reasoningOpen && (
                            <motion.div
                              initial={{ opacity: 0, height: 0 }}
                              animate={{ opacity: 1, height: "auto" }}
                              exit={{ opacity: 0, height: 0 }}
                              className="overflow-hidden"
                            >
                              <p className="mt-2 text-xs text-muted-foreground leading-relaxed bg-muted/30 rounded-md p-3 border border-border/40 italic">
                                "{result.spec.agentReasoning}"
                              </p>
                            </motion.div>
                          )}
                        </AnimatePresence>
                      </div>
                      )}
                    </CardContent>
                  </Card>

                  {/* Accept / Reject */}
                  <div className="flex gap-2">
                    <Button className="flex-1 gap-1.5" onClick={handleAccept}>
                      <Check className="w-4 h-4" />
                      {acceptLabel ?? "Accept — add to config"}
                    </Button>
                    <Button variant="outline" className="flex-1 gap-1.5" onClick={initialDraft ? onClose : handleReject}>
                      <X className="w-4 h-4" />
                      {initialDraft ? "Not now" : "Reject — try again"}
                    </Button>
                  </div>
                </motion.div>
              )}
            </div>
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
}
