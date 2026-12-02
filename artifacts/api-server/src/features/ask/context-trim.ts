/**
 * Ask Munim — the pure trimming order for an over-budget prompt (blueprint
 * C9). Deliberately NOT wired into any pipeline step: config.ts's
 * ASK_BUDGET_TRIM flag exists for when it is, but as of this module nothing
 * calls trimContext, so the flag is currently a no-op even when "on". This
 * file exists to have the ORDER settled and unit-tested ahead of that wiring:
 *
 *   1. oldest conversation history turns first (they matter least — a
 *      follow-up mostly needs the last turn or two, not the first),
 *   2. then gathered rows beyond a cap per table (keep the executor's own
 *      first N rows per table — never a re-sort, which would silently change
 *      which rows the answer sees vs. what was actually computed),
 *   3. then memory, dropped whole rather than partially (a half a persona
 *      block is worse than none).
 *
 * `estimateChars` is injected rather than hardcoded so this stays a pure,
 * standalone function with no dependency on how any real prompt is built —
 * the caller supplies whatever size function matches its own prompt shape.
 */

export interface TrimmableContext {
  /** Oldest first — the order every caller already keeps history in. */
  history: { text: string }[];
  /** One entry per table the plan gathered from. */
  gathered: { table: string; rows: unknown[] }[];
  /** Durable memory / persona block, dropped whole (never partially). */
  memory?: string;
}

export interface TrimResult extends TrimmableContext {
  trimmedHistoryTurns: number;
  trimmedGatheredRows: number;
  droppedMemory: boolean;
}

/**
 * Apply the trim order until `estimateChars(candidate) <= targetChars` or
 * there is nothing left to trim. Pure — never mutates `input`.
 */
export function trimContext(
  input: TrimmableContext,
  targetChars: number,
  estimateChars: (context: TrimmableContext) => number,
  maxRowsPerTable = 50,
): TrimResult {
  let history = [...input.history];
  let gathered = input.gathered.map((g) => ({ ...g, rows: [...g.rows] }));
  let memory = input.memory;
  let trimmedHistoryTurns = 0;
  let trimmedGatheredRows = 0;
  let droppedMemory = false;

  const snapshot = (): TrimmableContext => ({ history, gathered, memory });
  const overBudget = () => estimateChars(snapshot()) > targetChars;

  if (!overBudget()) {
    return { history, gathered, memory, trimmedHistoryTurns, trimmedGatheredRows, droppedMemory };
  }

  // 1. Oldest history turns first.
  while (history.length > 0 && overBudget()) {
    history = history.slice(1);
    trimmedHistoryTurns++;
  }

  // 2. Gathered rows beyond the per-table cap — keep the first N as gathered,
  // never re-sorted, so the rows that remain are still exactly what the
  // executor returned for that table.
  if (overBudget()) {
    gathered = gathered.map((g) => {
      if (g.rows.length > maxRowsPerTable) {
        trimmedGatheredRows += g.rows.length - maxRowsPerTable;
        return { ...g, rows: g.rows.slice(0, maxRowsPerTable) };
      }
      return g;
    });
  }

  // 3. Memory, dropped whole.
  if (overBudget() && memory) {
    memory = undefined;
    droppedMemory = true;
  }

  return { history, gathered, memory, trimmedHistoryTurns, trimmedGatheredRows, droppedMemory };
}
