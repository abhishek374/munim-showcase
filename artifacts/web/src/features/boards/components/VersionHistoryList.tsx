/**
 * The board's spec-version log as a list with per-version Restore — shared by
 * the board header's "spec vN" chip popover and the dock's ⋮ Version history
 * panel, so the two can never drift on restore semantics (append, never
 * rewrite).
 */
import { toast } from "sonner"
import { useBoardVersions, useRollbackBoard } from "@/features/boards/api"

export function VersionHistoryList({
  slug,
  currentVersion,
  enabled,
  onRestored,
}: {
  slug: string
  /** The live version — its row gets no Restore button. */
  currentVersion: number
  /** Lazy-load gate (only fetch while visible). */
  enabled: boolean
  onRestored?: () => void
}) {
  const { data } = useBoardVersions(slug, enabled)
  const rollback = useRollbackBoard()
  return (
    <div className="max-h-[300px] overflow-y-auto" data-testid="version-history-list">
      {(data?.versions ?? []).slice(0, 5).map((v) => (
        <div
          key={v.version}
          className="px-3 py-2 flex items-center gap-2 border-t text-[12px]"
          style={{ borderColor: "var(--rule)" }}
        >
          <span className="font-medium shrink-0" style={{ fontVariantNumeric: "tabular-nums" }}>
            v{v.version}
          </span>
          <span className="flex-1 min-w-0" style={{ color: "var(--mut)" }} title={v.label}>
            <span className="block truncate">{v.label || "—"}</span>
            {v.createdByEmail && (
              <span className="block truncate text-[11px]" style={{ color: "var(--mut2)" }}>
                {v.createdByEmail}
              </span>
            )}
          </span>
          {v.version !== currentVersion && (
            <button
              onClick={() =>
                rollback.mutate(
                  { slug, toVersion: v.version },
                  {
                    onSuccess: (r) => {
                      toast(`Restored v${r.rolledBackTo} as v${r.version}`)
                      onRestored?.()
                    },
                    onError: (e) => toast(e instanceof Error ? e.message : "Couldn't restore that version"),
                  },
                )
              }
              disabled={rollback.isPending}
              className="shrink-0 rounded-[7px] border px-2 py-0.5 text-[11px] disabled:opacity-50"
              style={{ borderColor: "var(--rule2)", color: "var(--ink)" }}
            >
              Restore
            </button>
          )}
        </div>
      ))}
      {data && data.versions.length === 0 && (
        <div className="px-3 py-3 text-[12px]" style={{ color: "var(--mut2)" }}>
          No versions yet — they start with the first edit.
        </div>
      )}
    </div>
  )
}
