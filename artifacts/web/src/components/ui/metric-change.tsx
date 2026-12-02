import { formatCurrency, formatNumber } from "@/lib/utils"
import { ArrowUpRight, ArrowDownRight, Minus } from "lucide-react"
import { cn } from "@/lib/utils"

export function MetricChange({ value, suffix = "%", inverted = false }: { value: number | null | undefined, suffix?: string, inverted?: boolean }) {
  // null/undefined = no baseline to compare against (date gap) — show an
  // explicit "no baseline" state, never a fake 0%.
  if (value == null) {
    return (
      <span className="inline-flex items-center text-muted-foreground text-sm font-medium">
        <Minus className="w-3 h-3 mr-1" />
        no baseline
      </span>
    )
  }

  const isPositive = value > 0
  const isZero = value === 0
  
  const isGood = isZero ? true : (inverted ? !isPositive : isPositive)
  
  if (isZero) {
    return (
      <span className="inline-flex items-center text-muted-foreground text-sm font-medium">
        <Minus className="w-3 h-3 mr-1" />
        0{suffix}
      </span>
    )
  }

  return (
    <span className={cn(
      "inline-flex items-center text-sm font-medium",
      isGood ? "text-[var(--pos)]" : "text-[var(--neg)]"
    )}>
      {isPositive ? <ArrowUpRight className="w-3 h-3 mr-1" /> : <ArrowDownRight className="w-3 h-3 mr-1" />}
      {Math.abs(value)}{suffix}
    </span>
  )
}
