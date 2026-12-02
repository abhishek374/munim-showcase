import { useState, useEffect, useMemo } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Send, ChevronDown, ChevronUp, CheckCircle2, AlertCircle, Plus } from "lucide-react";
import { motion } from "framer-motion";
import {
  fetchSuggestions,
  fetchPulseDelivery,
  fetchChannels,
  activatePulse,
  deactivatePulse,
} from "@/features/whatsapp/api";
import { RegisterChannelForm } from "@/features/whatsapp/components/RegisterChannelForm";

const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function daysSummary(days: string): string {
  if (days === "*" || !days) return "Every day";
  const names = days
    .split(",")
    .map((d) => DAY_LABELS[parseInt(d, 10)] ?? d);
  return names.join(" · ");
}

function formatTime12h(time: string): string {
  const [h, m] = time.split(":").map((n) => parseInt(n, 10));
  const ampm = h >= 12 ? "pm" : "am";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, "0")} ${ampm}`;
}

/**
 * Inline delivery controls on a pulse card — suggested channel chips (top 2
 * pre-checked with reasons), time chips, collapsed day summary, activation
 * summary line, and Start/Stop Delivering.
 */
export function DeliveryPanel({ reportType }: { reportType: string }) {
  const qc = useQueryClient();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [initialised, setInitialised] = useState(false);
  const [time, setTime] = useState<string>("");
  const [customTime, setCustomTime] = useState(false);
  const [days, setDays] = useState<string>("*");
  const [daysOpen, setDaysOpen] = useState(false);
  const [showRegister, setShowRegister] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [justActivated, setJustActivated] = useState(false);

  const { data: delivery = [], isLoading: deliveryLoading } = useQuery({
    queryKey: ["pulse-delivery", reportType],
    queryFn: () => fetchPulseDelivery(reportType),
  });

  const isDelivering = delivery.length > 0;

  const { data: suggestions, isLoading: sugLoading } = useQuery({
    queryKey: ["pulse-suggestions", reportType],
    queryFn: () => fetchSuggestions(reportType),
    enabled: !isDelivering,
  });

  const { data: channels = [] } = useQuery({
    queryKey: ["channels"],
    queryFn: fetchChannels,
  });

  const channelById = useMemo(
    () => new Map(channels.map((c) => [c.id, c])),
    [channels],
  );

  // Initialise chips from suggestions exactly once per panel mount
  useEffect(() => {
    if (initialised || !suggestions) return;
    const pre = new Set(
      suggestions.channels.filter((c) => c.suggested).map((c) => c.channelId),
    );
    setSelected(pre);
    setTime(suggestions.time.primary.time);
    const defaultDays =
      suggestions.cadence === "weekly" ? "1" :
      suggestions.cadence === "bi-weekly" ? "2,5" : "*";
    setDays(defaultDays);
    setInitialised(true);
  }, [suggestions, initialised]);

  const activateMutation = useMutation({
    mutationFn: activatePulse,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["pulse-delivery", reportType] });
      qc.invalidateQueries({ queryKey: ["channels"] });
      setJustActivated(true);
      setTimeout(() => setJustActivated(false), 8000);
      setError(null);
    },
    onError: (err: Error) => setError(err.message),
  });

  const deactivateMutation = useMutation({
    mutationFn: () => deactivatePulse(reportType),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["pulse-delivery", reportType] });
      qc.invalidateQueries({ queryKey: ["pulse-suggestions", reportType] });
      qc.invalidateQueries({ queryKey: ["channels"] });
      setInitialised(false); // re-seed suggestions next time
      setError(null);
    },
    onError: (err: Error) => setError(err.message),
  });

  function toggleChannel(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleDay(d: number) {
    const current = days === "*" ? [] : days.split(",").map((n) => parseInt(n, 10));
    const set = new Set(current);
    if (set.has(d)) set.delete(d);
    else set.add(d);
    if (set.size === 0 || set.size === 7) setDays("*");
    else setDays([...set].sort((a, b) => a - b).join(","));
  }

  // ── Delivering state — summary + Stop ───────────────────────────────────────
  if (isDelivering) {
    const first = delivery[0]!;
    const names = delivery
      .map((d) => channelById.get(d.channelId)?.displayName ?? "…")
      .join(", ");
    return (
      <div className="rounded-md border border-emerald-500/25 bg-emerald-500/5 p-3 space-y-2">
        <div className="flex items-center gap-1.5 text-xs text-emerald-400 font-medium">
          <CheckCircle2 className="w-3.5 h-3.5" />
          Delivering
        </div>
        <p className="text-xs text-muted-foreground leading-relaxed">
          {formatTime12h(first.sendTime)} · {daysSummary(first.days)} → {names}
        </p>
        {justActivated && (
          <p className="text-[11px] text-emerald-400">
            Sample sent to every selected channel — check WhatsApp.
          </p>
        )}
        {error && <p className="text-[11px] text-destructive">{error}</p>}
        <Button
          size="sm"
          variant="outline"
          className="h-6 text-[11px] w-full"
          disabled={deactivateMutation.isPending}
          onClick={() => deactivateMutation.mutate()}
        >
          {deactivateMutation.isPending ? <Spinner className="w-3 h-3 mr-1" /> : null}
          Stop delivering
        </Button>
      </div>
    );
  }

  if (deliveryLoading || sugLoading) {
    return (
      <div className="flex items-center gap-2 text-xs text-muted-foreground p-2">
        <Spinner className="w-3.5 h-3.5" /> Loading delivery options…
      </div>
    );
  }

  // ── Empty state — no registered channels yet ────────────────────────────────
  if (channels.length === 0 || showRegister) {
    return (
      <div className="rounded-md border border-border/60 p-3 space-y-2">
        {channels.length === 0 && !showRegister ? (
          <>
            <p className="text-xs text-muted-foreground">
              No channels registered yet. Register a WhatsApp group to start
              delivering this report.
            </p>
            <Button
              size="sm"
              variant="outline"
              className="h-7 text-xs w-full gap-1.5"
              onClick={() => setShowRegister(true)}
            >
              <Plus className="w-3 h-3" /> Register a channel
            </Button>
          </>
        ) : (
          <RegisterChannelForm
            onRegistered={() => setShowRegister(false)}
            onCancel={() => setShowRegister(false)}
          />
        )}
      </div>
    );
  }

  const suggestionByChannel = new Map(
    (suggestions?.channels ?? []).map((s) => [s.channelId, s]),
  );
  const orderedChannels = [
    ...(suggestions?.channels ?? []).map((s) => channelById.get(s.channelId)).filter(Boolean),
    // Any channels the suggestion list missed (e.g. newly registered)
    ...channels.filter((c) => !suggestionByChannel.has(c.id)),
  ] as NonNullable<ReturnType<typeof channelById.get>>[];

  const timeOptions = suggestions
    ? [suggestions.time.primary.time, ...suggestions.time.alternates.filter((t) => t !== suggestions.time.primary.time)]
    : [];

  const selectedNames = [...selected]
    .map((id) => channelById.get(id)?.displayName)
    .filter(Boolean)
    .join(", ");

  // ── Configure state — chips + Start Delivering ──────────────────────────────
  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      className="rounded-md border border-border/60 p-3 space-y-3"
    >
      {/* Deliver-to chip row */}
      <div className="space-y-1.5">
        <p className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">
          Deliver to
        </p>
        <div className="flex flex-wrap gap-1.5">
          {orderedChannels.map((ch) => {
            const sug = suggestionByChannel.get(ch.id);
            const isOn = selected.has(ch.id);
            return (
              <button
                key={ch.id}
                onClick={() => toggleChannel(ch.id)}
                className={`px-2.5 py-1 rounded-full text-[11px] border transition-colors ${
                  isOn
                    ? "border-primary bg-primary/10 text-primary font-medium"
                    : "border-border text-muted-foreground hover:border-primary/40"
                }`}
                title={sug?.reason ?? undefined}
              >
                {ch.displayName}
                {sug?.suggested && sug.reason && (
                  <span className={`ml-1 ${isOn ? "text-primary/70" : "text-muted-foreground/60"}`}>
                    · {sug.reason}
                  </span>
                )}
              </button>
            );
          })}
          <button
            onClick={() => setShowRegister(true)}
            className="px-2.5 py-1 rounded-full text-[11px] border border-dashed border-border text-muted-foreground hover:border-primary/40 hover:text-foreground transition-colors"
          >
            <Plus className="w-2.5 h-2.5 inline mr-0.5" />
            Register
          </button>
        </div>
      </div>

      {/* Time chips */}
      <div className="space-y-1.5">
        <p className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">
          Send at
        </p>
        <div className="flex flex-wrap items-center gap-1.5">
          {timeOptions.map((t) => (
            <button
              key={t}
              onClick={() => { setTime(t); setCustomTime(false); }}
              className={`px-2.5 py-1 rounded-full text-[11px] border transition-colors ${
                time === t && !customTime
                  ? "border-primary bg-primary/10 text-primary font-medium"
                  : "border-border text-muted-foreground hover:border-primary/40"
              }`}
            >
              {formatTime12h(t)}
              {t === suggestions?.time.primary.time && suggestions.time.primary.reason && (
                <span className="ml-1 opacity-70">· {suggestions.time.primary.reason}</span>
              )}
            </button>
          ))}
          {customTime ? (
            <Input
              type="time"
              value={time}
              onChange={(e) => setTime(e.target.value)}
              className="h-6 w-24 text-[11px] px-1.5"
            />
          ) : (
            <button
              onClick={() => setCustomTime(true)}
              className="px-2.5 py-1 rounded-full text-[11px] border border-dashed border-border text-muted-foreground hover:border-primary/40 transition-colors"
            >
              Custom…
            </button>
          )}
        </div>
      </div>

      {/* Collapsed day summary */}
      <div className="space-y-1.5">
        <button
          className="flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground w-full"
          onClick={() => setDaysOpen((v) => !v)}
        >
          <span className="font-medium uppercase tracking-wider">Days:</span>
          <span>{daysSummary(days)}</span>
          {daysOpen ? <ChevronUp className="w-3 h-3 ml-auto" /> : <ChevronDown className="w-3 h-3 ml-auto" />}
        </button>
        {daysOpen && (
          <div className="flex gap-1">
            {DAY_LABELS.map((label, i) => {
              const active = days === "*" || days.split(",").includes(String(i));
              return (
                <button
                  key={label}
                  onClick={() => toggleDay(i)}
                  className={`flex-1 py-1 rounded text-[10px] border transition-colors ${
                    active
                      ? "border-primary/60 bg-primary/10 text-primary"
                      : "border-border text-muted-foreground"
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Activation summary + Start */}
      {selected.size > 0 && time && (
        <p className="text-[11px] text-muted-foreground leading-relaxed">
          Will send at <span className="text-foreground">{formatTime12h(time)}</span>,{" "}
          {daysSummary(days).toLowerCase()}, to{" "}
          <span className="text-foreground">{selectedNames}</span>. A sample goes
          out immediately.
        </p>
      )}

      {error && (
        <div className="flex items-start gap-1.5 text-destructive text-[11px]">
          <AlertCircle className="w-3 h-3 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      <Button
        size="sm"
        className="h-7 text-xs w-full gap-1.5"
        disabled={selected.size === 0 || !time || activateMutation.isPending}
        onClick={() =>
          activateMutation.mutate({
            reportType,
            channelIds: [...selected],
            time,
            days,
          })
        }
      >
        {activateMutation.isPending ? <Spinner className="w-3 h-3" /> : <Send className="w-3 h-3" />}
        Start delivering
      </Button>
    </motion.div>
  );
}
