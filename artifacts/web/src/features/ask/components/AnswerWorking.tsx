/**
 * The working drawer — "show me the math behind this answer".
 *
 * "How this was calculated" — collapsed by default at the bottom of every
 * answer that executed metrics (decision 2, 4-Oct-2026: always offered);
 * one click expands the structured table: what each metric IS (the semantic
 * layer's definition — "how do you define dead stock value?"), the real
 * table it ran on, the conditions actually applied, the resolved date
 * window, and what came back. One row per distinct metric — an RCA that
 * scanned one metric five ways is still one row (a row per query was the
 * "database log" the first mockup was rejected for).
 *
 * The rows are the server's code-built account of the executed calls
 * (workingDetail), never the model's free-text recap, so what the drawer
 * says matches what actually ran.
 */
import * as React from "react"
import { ChevronRight } from "lucide-react"
import type { AskWorkingEntry } from "../api"

const COLUMNS: { key: keyof AskWorkingEntry; label: string }[] = [
  { key: "table", label: "Data used" },
  { key: "conditions", label: "Conditions" },
  { key: "window", label: "Window" },
  { key: "result", label: "Result" },
]

/** The code-built definition: measure, base, conventions (decision 2, 4-Oct-2026). */
function CalculationDetail({ calc }: { calc: NonNullable<AskWorkingEntry["calculation"]> }) {
  const label = "uppercase tracking-wide text-[9.5px] font-medium"
  return (
    <div className="mt-1 text-[11px] leading-snug space-y-0.5" style={{ color: "var(--mut2)" }} data-testid="working-calculation">
      <div>
        <span className={label}>Measure</span> — {calc.measure}
      </div>
      {calc.base && (
        <div>
          <span className={label}>Base</span> — {calc.base}
        </div>
      )}
      {calc.conventions.length > 0 && (
        <div>
          <span className={label}>Conventions</span>
          <ul className="list-disc pl-4">
            {calc.conventions.map((c, i) => (
              <li key={i}>{c}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

export function AnswerWorking({ entries }: { entries: AskWorkingEntry[] }) {
  const [open, setOpen] = React.useState(false)
  if (!entries.length) return null

  return (
    <div className="border-t" style={{ borderColor: "var(--rule)" }}>
      <button
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        data-no-print
        className="w-full flex items-center gap-1.5 px-4 md:px-5 py-2 text-[12px] font-medium"
        style={{ color: "var(--mut2)" }}
        data-testid="working-toggle"
      >
        <ChevronRight
          className="w-3.5 h-3.5 transition-transform"
          style={{ transform: open ? "rotate(90deg)" : undefined }}
        />
        How this was calculated
        <span className="font-normal">
          · {entries.length} metric{entries.length === 1 ? "" : "s"}
        </span>
      </button>

      {open && (
        <div className="px-4 md:px-5 pb-3.5 overflow-x-auto" data-testid="working-table">
          <table className="w-full border-collapse text-[12px]">
            <thead>
              <tr style={{ background: "var(--bg)" }}>
                <th
                  className="px-3 py-2 text-left font-medium whitespace-nowrap"
                  style={{ color: "var(--mut2)", borderBottom: "1px solid var(--rule)" }}
                >
                  Metric
                </th>
                {COLUMNS.map((c) => (
                  <th
                    key={c.key}
                    className="px-3 py-2 text-left font-medium whitespace-nowrap"
                    style={{ color: "var(--mut2)", borderBottom: "1px solid var(--rule)" }}
                  >
                    {c.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {entries.map((entry, index) => (
                <tr key={index} className="border-t align-top" style={{ borderColor: "var(--rule)" }}>
                  <td className="px-3 py-2" style={{ minWidth: 220, maxWidth: 340 }}>
                    <div className="font-medium">{entry.metric}</div>
                    <div className="mt-0.5 text-[11px] leading-snug" style={{ color: "var(--mut2)" }}>
                      <span className="uppercase tracking-wide text-[9.5px] font-medium">
                        How it&#39;s defined
                      </span>{" "}
                      — {entry.definition}
                    </div>
                    {entry.calculation && <CalculationDetail calc={entry.calculation} />}
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap">{entry.table}</td>
                  <td className="px-3 py-2" style={{ minWidth: 140, maxWidth: 260 }}>
                    {entry.conditions}
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap">{entry.window}</td>
                  <td className="px-3 py-2 whitespace-nowrap">{entry.result}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
