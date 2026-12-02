/**
 * TargetPicker — the ONE "which target?" list (board-picker design §2.9).
 *
 * Generic: groups → rows → pick, plus an optional create row and its one-field
 * sub-state. It knows nothing about boards or pulses; the adapters
 * (BoardTargetPicker, PulsePickerDialog) turn their data into groups and the
 * hosts (the answer strip's popover/sheet, the dialogs) only add chrome.
 *
 * - cmdk with shouldFilter={false}: we filter and rank ourselves, because
 *   cmdk's fuzzy score would reorder the Suggested group. A row matches when
 *   every query token is a prefix of a token in its label or keywords; a
 *   label match sorts above a keyword match, group order otherwise kept.
 * - The create row is never filtered out; with a query that names no row it
 *   reads Create “<query>” and the query becomes the name.
 * - The search input stays MOUNTED when `searchable` is false (visually
 *   collapsed), so ↑↓ / ↵ / typeahead behave the same at every size.
 * - Rows are nouns: the label, then the reason (Suggested only) and the meta.
 */
import * as React from "react"
import { Command as CommandPrimitive } from "cmdk"
import { Lock, Plus, Search } from "lucide-react"
import { cn } from "@/lib/utils"

export interface TargetItem {
  id: string
  label: string
  /** Right-hand meta, e.g. "7 tiles". */
  meta?: string
  /** Why it is suggested — the adapter sets it only on suggested rows. */
  reason?: string
  private?: boolean
  disabled?: boolean
  /** Secondary search fields, in priority order (section label, description). */
  keywords?: string[]
  /** A sub-heading inside the group (All boards → Trading, Inventory…). */
  subgroup?: string
  testId?: string
}

export interface TargetGroup {
  id: string
  heading?: string
  /** Print the row count in the heading ("All boards · 117"). */
  showCount?: boolean
  items: TargetItem[]
}

export interface TargetCreate {
  /** "New board". */
  rowLabel: string
  /** The card title — the name prefilled when nothing was typed. */
  defaultName: string
  /** "Board name". */
  nameLabel: string
  /** "Create and add". */
  submitLabel: string
  /** "Only I can see this board" — omitted, no checkbox. */
  privateLabel?: string
  busy?: boolean
  onCreate: (name: string, opts: { private: boolean }) => void
}

export interface TargetPickerHandle {
  /** Esc from a host: leave the create sub-state. True when it did (the host then keeps the picker open). */
  back: () => boolean
}

export interface TargetPickerProps {
  groups: TargetGroup[]
  /** Pre-highlighted row (aria-selected), so ↵ picks the suggestion. */
  highlightedId?: string | null
  searchable: boolean
  searchPlaceholder: string
  /** Accessible name of the listbox ("Boards"). */
  listLabel: string
  /** "board" — used in the no-match line. */
  noun: string
  create?: TargetCreate
  onPick: (id: string) => void
  busy?: boolean
  /** Right side of the footer when not searching ("12 boards you can edit"). */
  footer?: string
  /** The ↵ hint verb in the footer. */
  pickVerb?: string
}

export const CREATE_ROW_VALUE = "__target-create__"
const NAME_MAX = 60

function tokens(s: string): string[] {
  return s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
}

/** 0 = the label matches, 1 = the first keyword, 2 = any other field / the union; null = no match. */
export function matchTier(item: Pick<TargetItem, "label" | "keywords">, query: string): number | null {
  const q = tokens(query)
  if (!q.length) return 0
  const fields = [item.label, ...(item.keywords ?? [])].map(tokens)
  const covers = (words: string[]) => q.every((t) => words.some((w) => w.startsWith(t)))
  for (let i = 0; i < fields.length; i++) if (covers(fields[i]!)) return Math.min(i, 2)
  return covers(fields.flat()) ? 2 : null
}

const rowCls =
  "flex items-center gap-2 px-3.5 py-[7px] min-h-[36px] pointer-coarse:min-h-[44px] cursor-pointer select-none outline-none data-[selected=true]:bg-[var(--hov)] hover:bg-[var(--hov)] data-[disabled=true]:opacity-50 data-[disabled=true]:cursor-default"

export const TargetPicker = React.forwardRef<TargetPickerHandle, TargetPickerProps>(function TargetPicker(
  { groups, highlightedId, searchable, searchPlaceholder, listLabel, noun, create, onPick, busy, footer, pickVerb = "add" },
  ref,
) {
  const [query, setQuery] = React.useState("")
  const [mode, setMode] = React.useState<"list" | "create">("list")
  const [name, setName] = React.useState("")
  const [isPrivate, setPrivate] = React.useState(false)
  const searchRef = React.useRef<HTMLInputElement>(null)
  const nameRef = React.useRef<HTMLInputElement>(null)
  const q = query.trim()

  const filtered = React.useMemo(() => {
    if (!q) return groups.filter((g) => g.items.length)
    return groups
      .map((g) => ({
        ...g,
        items: g.items
          .map((it, i) => ({ it, i, tier: matchTier(it, q) }))
          .filter((x): x is { it: TargetItem; i: number; tier: number } => x.tier !== null)
          .sort((a, b) => a.tier - b.tier || a.i - b.i)
          .map((x) => x.it),
      }))
      .filter((g) => g.items.length)
  }, [groups, q])

  const total = groups.reduce((n, g) => n + g.items.length, 0)
  const shown = filtered.reduce((n, g) => n + g.items.length, 0)
  const exact = Boolean(q) && groups.some((g) => g.items.some((it) => it.label.trim().toLowerCase() === q.toLowerCase()))
  const typedName = Boolean(q) && !exact

  // The highlight: the suggestion on open, the first match while typing.
  const idsKey = filtered.map((g) => g.items.map((i) => i.id).join(",")).join("|")
  const [value, setValue] = React.useState<string>("")
  React.useEffect(() => {
    const ids = filtered.flatMap((g) => g.items.filter((i) => !i.disabled).map((i) => i.id))
    if (!q && highlightedId && ids.includes(highlightedId)) setValue(highlightedId)
    else setValue(ids[0] ?? (create ? CREATE_ROW_VALUE : ""))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, idsKey, highlightedId])

  React.useEffect(() => {
    if (mode === "create") {
      nameRef.current?.focus()
      nameRef.current?.select()
    } else {
      searchRef.current?.focus()
    }
  }, [mode])

  function enterCreate() {
    if (!create || busy) return
    setName((typedName ? q : create.defaultName).slice(0, NAME_MAX))
    setMode("create")
  }

  function back(): boolean {
    if (mode !== "create") return false
    setMode("list")
    return true
  }
  React.useImperativeHandle(ref, () => ({ back }))

  function submitCreate() {
    if (!create || create.busy) return
    const n = name.trim() || create.defaultName.slice(0, NAME_MAX)
    create.onCreate(n, { private: isPrivate })
  }

  if (mode === "create" && create) {
    return (
      <form
        data-testid="target-create-pane"
        className="flex flex-col gap-2.5 px-3.5 py-3"
        onSubmit={(e) => {
          e.preventDefault()
          submitCreate()
        }}
      >
        <label htmlFor="target-create-name" className="text-[11px] font-semibold" style={{ color: "var(--mut)" }}>
          {create.nameLabel}
        </label>
        <input
          id="target-create-name"
          ref={nameRef}
          value={name}
          maxLength={NAME_MAX}
          onChange={(e) => setName(e.target.value)}
          onFocus={(e) => e.currentTarget.select()}
          onKeyDown={(e) => {
            // Esc goes back to the list, not out of the picker.
            if (e.key === "Escape") {
              e.preventDefault()
              e.stopPropagation()
              back()
            }
          }}
          className="w-full text-[13.5px] px-2.5 py-1.5 rounded-[8px] border outline-none focus-visible:ring-2 focus-visible:ring-[var(--acc-soft)]"
          style={{ borderColor: "var(--acc)", background: "var(--bg)", color: "var(--ink)" }}
        />
        {create.privateLabel && (
          <label className="flex items-center gap-2 text-[12.5px] cursor-pointer" style={{ color: "var(--mut)" }}>
            <input type="checkbox" checked={isPrivate} onChange={(e) => setPrivate(e.target.checked)} className="h-3.5 w-3.5" />
            {create.privateLabel}
          </label>
        )}
        <div className="flex items-center justify-end gap-2">
          <button type="button" onClick={back} className="text-[12.5px] px-2 py-1.5 rounded-[8px]" style={{ color: "var(--mut)" }}>
            Back
          </button>
          <button
            type="submit"
            disabled={create.busy}
            className="text-[12px] font-semibold px-3 py-1.5 rounded-[8px] disabled:opacity-60"
            style={{ background: "var(--acc)", color: "#fff" }}
          >
            {create.busy ? "Creating…" : create.submitLabel}
          </button>
        </div>
      </form>
    )
  }

  return (
    <CommandPrimitive
      shouldFilter={false}
      loop
      value={value}
      onValueChange={setValue}
      label={listLabel}
      aria-busy={busy || undefined}
      className="flex flex-col w-full overflow-hidden"
    >
      <div
        className={cn("flex items-center gap-2 px-3 border-b", !searchable && "sr-only")}
        style={{ borderColor: "var(--rule)" }}
      >
        <Search className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--mut2)" }} aria-hidden />
        <CommandPrimitive.Input
          ref={searchRef}
          autoFocus
          value={query}
          onValueChange={setQuery}
          placeholder={searchPlaceholder}
          aria-label={searchPlaceholder}
          className="flex-1 h-10 bg-transparent outline-none text-[13.5px] placeholder:text-[var(--mut2)]"
          style={{ color: "var(--ink)" }}
        />
        <span className="num text-[10px] rounded-[5px] border px-1" style={{ color: "var(--mut2)", borderColor: "var(--rule2)" }} aria-hidden>
          esc
        </span>
      </div>
      <CommandPrimitive.List aria-label={listLabel} className="max-h-[min(392px,60vh)] overflow-y-auto overflow-x-hidden py-1">
        {create && (
          <CommandPrimitive.Item
            value={CREATE_ROW_VALUE}
            onSelect={enterCreate}
            disabled={busy}
            data-testid="target-create-row"
            className={rowCls}
            style={{ color: "var(--acc)" }}
          >
            <Plus className="h-[13px] w-[13px] shrink-0" aria-hidden />
            <span className="flex-1 min-w-0 truncate text-[13.5px] font-medium">
              {typedName ? `Create “${q}”` : create.rowLabel}
            </span>
            {!typedName && (
              <span className="min-w-0 max-w-[55%] truncate text-[11px]" style={{ color: "var(--mut)" }}>
                “{create.defaultName}”
              </span>
            )}
          </CommandPrimitive.Item>
        )}
        {q && shown === 0 && (
          <div className="px-3.5 py-2 text-[12px]" style={{ color: "var(--mut)" }}>
            No {noun} called “{q}”{create ? " — create it, or clear the search." : "."}
          </div>
        )}
        {filtered.map((g) => (
          <CommandPrimitive.Group
            key={g.id}
            heading={
              g.heading ? (
                <>
                  {g.heading}
                  {g.showCount && <span className="num font-medium tracking-normal"> · {g.items.length}</span>}
                </>
              ) : undefined
            }
            className="pt-1.5 [&_[cmdk-group-heading]]:px-3.5 [&_[cmdk-group-heading]]:pt-1.5 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:text-[10.5px] [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:uppercase [&_[cmdk-group-heading]]:tracking-[0.06em] [&_[cmdk-group-heading]]:text-[var(--mut2)]"
          >
            {g.items.map((it, i) => {
              const sub = it.subgroup && it.subgroup !== g.items[i - 1]?.subgroup ? it.subgroup : null
              const accessibleName = [it.label, it.reason, it.private ? "private" : null, it.meta].filter(Boolean).join(", ")
              return (
                <React.Fragment key={it.id}>
                  {sub && (
                    <div className="px-3.5 pt-2 pb-0.5 text-[11px] font-medium" style={{ color: "var(--mut)" }} aria-hidden>
                      {sub}
                    </div>
                  )}
                  <CommandPrimitive.Item
                    value={it.id}
                    disabled={busy || it.disabled}
                    onSelect={() => onPick(it.id)}
                    data-testid={it.testId}
                    aria-label={accessibleName}
                    className={rowCls}
                  >
                    <span className="flex-1 min-w-0 truncate text-[13.5px] font-medium" style={{ color: "var(--ink)" }}>
                      {it.label}
                    </span>
                    {it.reason && (
                      <span className="shrink-0 text-[11px]" style={{ color: "var(--mut)" }}>
                        {it.reason}
                      </span>
                    )}
                    {(it.private || it.meta) && (
                      <span className="shrink-0 inline-flex items-center gap-1.5 text-[11px]" style={{ color: "var(--mut)" }}>
                        {it.private && (
                          <>
                            <Lock className="h-[11px] w-[11px]" aria-hidden />
                            private
                          </>
                        )}
                        {it.meta && <span className="num">{it.meta}</span>}
                      </span>
                    )}
                  </CommandPrimitive.Item>
                </React.Fragment>
              )
            })}
          </CommandPrimitive.Group>
        ))}
      </CommandPrimitive.List>
      <div
        className="flex items-center gap-3 px-3.5 py-[7px] border-t text-[10.5px]"
        style={{ borderColor: "var(--rule)", color: "var(--mut2)" }}
        aria-hidden
      >
        <span>↑↓ move</span>
        <span>↵ {pickVerb}</span>
        <span className="flex-1" />
        <span className="num">{q ? `${shown} of ${total}` : footer}</span>
      </div>
    </CommandPrimitive>
  )
})
