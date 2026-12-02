/**
 * "This board changed since you loaded it" — mounted once per board page.
 *
 * Any board write that lands on a 409 revision conflict raises it on the
 * conflict bus (board-sync.ts); this dialog shows who changed the board and
 * offers the two honest choices: Reload (take their version, your edit is
 * dropped) or Overwrite (resend your edit without the check). There is no
 * silent third path.
 */
import { useEffect, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { clearConflict, subscribeConflicts, type PendingConflict } from "../board-sync"

export function BoardConflictDialog() {
  const qc = useQueryClient()
  const [pending, setPending] = useState<PendingConflict | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => subscribeConflicts(setPending), [])

  if (!pending) return null
  const { error, onResolved } = pending
  const who = error.board?.ownerEmail ? `by ${error.board.ownerEmail}` : "by someone else"

  async function reload() {
    clearConflict()
    await qc.invalidateQueries({ queryKey: ["board", error.slug] })
    await qc.invalidateQueries({ queryKey: ["boards"] })
    toast("Reloaded the latest version — your change was not applied")
  }

  async function overwrite() {
    setBusy(true)
    try {
      await error.retry()
      clearConflict()
      await qc.invalidateQueries({ queryKey: ["board", error.slug] })
      await qc.invalidateQueries({ queryKey: ["board-versions", error.slug] })
      await qc.invalidateQueries({ queryKey: ["boards"] })
      onResolved?.()
      toast("Your change was applied over theirs")
    } catch (e) {
      toast(e instanceof Error ? e.message : "Couldn't apply your change")
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="board-conflict-title"
      data-testid="board-conflict-dialog"
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: "color-mix(in srgb, var(--ink) 40%, transparent)" }}
    >
      <div
        className="w-full max-w-[440px] rounded-[14px] border p-5 shadow-xl"
        style={{ background: "var(--surface)", borderColor: "var(--rule2)" }}
      >
        <h2 id="board-conflict-title" className="text-[15px] font-semibold">
          This board changed while you were editing
        </h2>
        <p className="mt-2 text-[13px] leading-relaxed" style={{ color: "var(--mut)" }}>
          “{error.board?.title ?? error.slug}” was updated {who} after you opened it. Reload to see their
          version and drop your edit, or overwrite to apply your edit on top of it. Either way, both
          versions stay in the board's history.
        </p>
        <div className="mt-4 flex items-center justify-end gap-2">
          <button
            onClick={reload}
            disabled={busy}
            data-testid="conflict-reload"
            className="rounded-[9px] border px-3.5 py-1.5 text-[12.5px] font-medium disabled:opacity-60"
            style={{ borderColor: "var(--rule2)", color: "var(--ink)" }}
          >
            Reload theirs
          </button>
          <button
            onClick={overwrite}
            disabled={busy}
            data-testid="conflict-overwrite"
            className="rounded-[9px] px-3.5 py-1.5 text-[12.5px] font-semibold disabled:opacity-60"
            style={{ background: "var(--acc)", color: "#fff" }}
          >
            {busy ? "Applying…" : "Overwrite with mine"}
          </button>
        </div>
      </div>
    </div>
  )
}
