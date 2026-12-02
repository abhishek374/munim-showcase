import { Calendar } from "lucide-react"
import { cn } from "@/lib/utils"

const CADENCE_COLORS: Record<string, string> = {
  daily: "bg-blue-500/15 text-blue-400 border-blue-500/30",
  weekly: "bg-purple-500/15 text-purple-400 border-purple-500/30",
  exception: "bg-amber-500/15 text-amber-400 border-amber-500/30",
  "bi-weekly": "bg-teal-500/15 text-teal-400 border-teal-500/30",
  "post-event": "bg-rose-500/15 text-rose-400 border-rose-500/30",
}

export function CadenceChip({ cadence }: { cadence: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-full border font-medium",
        CADENCE_COLORS[cadence] ?? "bg-muted text-muted-foreground border-border"
      )}
    >
      <Calendar className="w-3 h-3" />
      {cadence}
    </span>
  )
}
