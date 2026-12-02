import { useState, useEffect, useRef } from "react"
import { Pencil } from "lucide-react"

export function extractThreshold(fireCondition: string): number | null {
  const m = fireCondition.match(/(\d+(?:\.\d+)?)\s*%/)
  return m ? parseFloat(m[1]) : null
}

export function replaceThreshold(fireCondition: string, newValue: number): string {
  return fireCondition.replace(/(\d+(?:\.\d+)?)\s*%/, `${newValue}%`)
}

export function ThresholdChip({
  fireCondition,
  onSave,
}: {
  fireCondition: string
  onSave: (newCondition: string) => void
}) {
  const threshold = extractThreshold(fireCondition)
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState<string>(threshold !== null ? String(threshold) : "")
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (editing) {
      requestAnimationFrame(() => inputRef.current?.focus())
    }
  }, [editing])

  if (threshold === null) return null

  function handleCommit() {
    const n = parseFloat(value)
    if (!isNaN(n) && n >= 0) {
      onSave(replaceThreshold(fireCondition, n))
    }
    setEditing(false)
  }

  return (
    <div className="inline-flex items-center gap-1">
      {editing ? (
        <span className="inline-flex items-center gap-1 bg-muted/70 border border-primary/40 rounded-full px-2 py-0.5 text-xs">
          <input
            ref={inputRef}
            type="number"
            min="0"
            step="0.5"
            className="w-12 bg-transparent outline-none text-foreground text-xs text-center"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onBlur={handleCommit}
            onKeyDown={(e) => {
              if (e.key === "Enter") handleCommit()
              if (e.key === "Escape") setEditing(false)
            }}
          />
          <span className="text-muted-foreground">%</span>
        </span>
      ) : (
        <button
          className="inline-flex items-center gap-1 bg-amber-500/10 border border-amber-500/30 text-amber-400 rounded-full px-2 py-0.5 text-xs hover:bg-amber-500/20 transition-colors group"
          onClick={() => {
            setValue(String(threshold))
            setEditing(true)
          }}
          title="Click to edit threshold"
        >
          ▾ {threshold}% below curve
          <Pencil className="w-2.5 h-2.5 opacity-60 group-hover:opacity-100" />
        </button>
      )}
    </div>
  )
}
