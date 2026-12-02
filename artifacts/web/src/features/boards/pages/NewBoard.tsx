/**
 * New Board creation flow:
 * 1. Name the board
 * 2. Pick cards from the card library
 * 3. Confirm → POST /api/boards → redirect to new board
 */
import { useState } from "react"
import { useLocation } from "wouter"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { PageHeader } from "@/components/PageHeader"
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import { Skeleton } from "@/components/ui/skeleton"
import { CheckCircle2, Search, Plus, X, LayoutDashboard } from "lucide-react"
import { cn } from "@/lib/utils"

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "")

interface CardTemplate {
  id: string
  title: string
  description?: string
  metricIds: string[]
  scope: string
  vizType: string
}

const VIZ_COLOURS: Record<string, string> = {
  kpi: "bg-blue-500/10 text-blue-600 dark:text-blue-400",
  table: "bg-violet-500/10 text-violet-600 dark:text-violet-400",
  chart: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  comparison: "bg-amber-500/10 text-amber-600 dark:text-amber-400",
  mixed: "bg-pink-500/10 text-pink-600 dark:text-pink-400",
  actions: "bg-red-500/10 text-red-600 dark:text-red-400",
}

export default function NewBoard() {
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()

  const [step, setStep] = useState<"name" | "cards" | "confirm">("name")
  const [boardName, setBoardName] = useState("")
  const [selectedCardIds, setSelectedCardIds] = useState<string[]>([])
  const [cardSearch, setCardSearch] = useState("")

  const { data: cardTemplates, isLoading: isCardsLoading } = useQuery<CardTemplate[]>({
    queryKey: ["cards"],
    queryFn: () => fetch(`${BASE}/api/cards`, { credentials: "include" }).then((r) => r.json()),
  })

  const createMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`${BASE}/api/boards`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: boardName, cardIds: selectedCardIds }),
        credentials: "include",
      })
      if (!res.ok) throw new Error("Failed to create board")
      return res.json() as Promise<{ id: string; slug?: string }>
    },
    onSuccess: (board) => {
      // Invalidate board list so sidebar refreshes
      queryClient.invalidateQueries({ queryKey: ["boards"] })
      // Navigate by slug — the rest of the app (and useAddCardToBoard's
      // ["board", slug] invalidation) addresses boards by slug, so landing on
      // /boards/<uuid> creates a cache entry no mutation ever refreshes.
      navigate(`/boards/${board.slug ?? board.id}`)
    },
  })

  const filteredCards = (cardTemplates ?? []).filter((c) => {
    const q = cardSearch.toLowerCase()
    return (
      !q ||
      c.title.toLowerCase().includes(q) ||
      (c.description ?? "").toLowerCase().includes(q) ||
      c.metricIds.some((m) => m.includes(q)) ||
      c.vizType.includes(q)
    )
  })

  const toggleCard = (id: string) => {
    setSelectedCardIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    )
  }

  const selectedCards = (cardTemplates ?? []).filter((c) => selectedCardIds.includes(c.id))

  return (
    <div className="p-8 max-w-5xl mx-auto w-full space-y-8">
      <PageHeader
        index="+"
        section="Boards"
        title="New Board"
        subtitle="Compose a custom board from the card library."
      />

      {/* Step indicator */}
      <div className="flex items-center gap-2 text-sm">
        {(["name", "cards", "confirm"] as const).map((s, i) => (
          <div key={s} className="flex items-center gap-2">
            {i > 0 && <div className="w-8 h-px bg-border" />}
            <button
              className={cn(
                "flex items-center gap-1.5 font-medium transition-colors",
                step === s
                  ? "text-foreground"
                  : i < ["name", "cards", "confirm"].indexOf(step)
                  ? "text-primary cursor-pointer"
                  : "text-muted-foreground/50 pointer-events-none"
              )}
              onClick={() => {
                if (i < ["name", "cards", "confirm"].indexOf(step)) setStep(s)
              }}
            >
              <span
                className={cn(
                  "w-5 h-5 rounded-full text-[10px] flex items-center justify-center border font-semibold",
                  step === s
                    ? "border-primary bg-primary text-primary-foreground"
                    : i < ["name", "cards", "confirm"].indexOf(step)
                    ? "border-primary text-primary"
                    : "border-muted-foreground/30 text-muted-foreground/40"
                )}
              >
                {i + 1}
              </span>
              <span className="capitalize hidden sm:inline">{s === "name" ? "Name" : s === "cards" ? "Add cards" : "Confirm"}</span>
            </button>
          </div>
        ))}
      </div>

      {/* ── Step 1: Name ─────────────────────────────────────────────── */}
      {step === "name" && (
        <div className="space-y-6 max-w-md">
          <div className="space-y-2">
            <label className="text-sm font-medium">Board name</label>
            <Input
              placeholder="e.g. Weekly ops review"
              value={boardName}
              onChange={(e) => setBoardName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && boardName.trim()) setStep("cards")
              }}
              autoFocus
            />
            <p className="text-xs text-muted-foreground">
              Choose a name that describes what you'll be watching on this board.
            </p>
          </div>
          <Button
            onClick={() => setStep("cards")}
            disabled={!boardName.trim()}
          >
            Continue
          </Button>
        </div>
      )}

      {/* ── Step 2: Card picker ───────────────────────────────────────── */}
      {step === "cards" && (
        <div className="space-y-6">
          <div className="flex items-center gap-3">
            <div className="relative flex-1 max-w-sm">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
              <Input
                placeholder="Search cards…"
                value={cardSearch}
                onChange={(e) => setCardSearch(e.target.value)}
                className="pl-9"
              />
            </div>
            <span className="text-sm text-muted-foreground">
              {selectedCardIds.length} selected
            </span>
          </div>

          {isCardsLoading ? (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {[1, 2, 3, 4, 5, 6].map((i) => (
                <Skeleton key={i} className="h-36" />
              ))}
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {filteredCards.map((card) => {
                const isSelected = selectedCardIds.includes(card.id)
                return (
                  <button
                    key={card.id}
                    onClick={() => toggleCard(card.id)}
                    className={cn(
                      "text-left rounded-xl border p-4 transition-all relative group",
                      isSelected
                        ? "border-primary bg-primary/5 ring-1 ring-primary"
                        : "border-border hover:border-primary/50 bg-card"
                    )}
                  >
                    {isSelected && (
                      <span className="absolute top-3 right-3 text-primary">
                        <CheckCircle2 className="w-4 h-4" />
                      </span>
                    )}
                    <div className="font-semibold text-sm mb-1 pr-6">{card.title}</div>
                    {card.description && (
                      <p className="text-xs text-muted-foreground mb-3 leading-relaxed">
                        {card.description}
                      </p>
                    )}
                    <div className="flex items-center gap-2 flex-wrap">
                      <Badge
                        variant="secondary"
                        className={cn(
                          "text-[10px] px-1.5 border-0",
                          VIZ_COLOURS[card.vizType] ?? ""
                        )}
                      >
                        {card.vizType}
                      </Badge>
                      <span className="text-[10px] text-muted-foreground">
                        {card.metricIds.length} metric{card.metricIds.length !== 1 ? "s" : ""}
                      </span>
                    </div>
                  </button>
                )
              })}

              {filteredCards.length === 0 && (
                <div className="col-span-full text-center py-12 text-muted-foreground">
                  No cards match "{cardSearch}".
                </div>
              )}
            </div>
          )}

          <div className="flex items-center justify-between pt-2">
            <Button variant="outline" onClick={() => setStep("name")}>
              Back
            </Button>
            <Button onClick={() => setStep("confirm")}>
              {selectedCardIds.length === 0
                ? "Continue without cards"
                : `Continue with ${selectedCardIds.length} card${selectedCardIds.length !== 1 ? "s" : ""}`}
            </Button>
          </div>
        </div>
      )}

      {/* ── Step 3: Confirm ───────────────────────────────────────────── */}
      {step === "confirm" && (
        <div className="space-y-6 max-w-lg">
          <Card>
            <CardHeader>
              <div className="flex items-center gap-3">
                <div className="p-2.5 rounded-lg bg-primary/10 text-primary">
                  <LayoutDashboard className="w-5 h-5" />
                </div>
                <div>
                  <CardTitle>{boardName}</CardTitle>
                  <CardDescription>
                    {selectedCards.length} card{selectedCards.length !== 1 ? "s" : ""}
                  </CardDescription>
                </div>
              </div>
            </CardHeader>
            <CardContent className="space-y-2">
              {selectedCards.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  No cards selected — you can add them after the board is created.
                </p>
              ) : (
                <ul className="space-y-1.5">
                  {selectedCards.map((card) => (
                    <li key={card.id} className="flex items-center gap-2 text-sm">
                      <Plus className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                      <span>{card.title}</span>
                      <Badge
                        variant="secondary"
                        className={cn("text-[10px] ml-auto border-0", VIZ_COLOURS[card.vizType] ?? "")}
                      >
                        {card.vizType}
                      </Badge>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>

          {createMutation.isError && (
            <p className="text-sm text-destructive">
              Something went wrong. Please try again.
            </p>
          )}

          <div className="flex items-center justify-between">
            <Button variant="outline" onClick={() => setStep("cards")}>
              Back
            </Button>
            <Button
              onClick={() => createMutation.mutate()}
              disabled={createMutation.isPending}
            >
              {createMutation.isPending ? "Creating…" : "Create board"}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
