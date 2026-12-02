/**
 * User skills — the composer + menu's Skills list (mirrors the M365 add-in).
 * A skill is {name, prompt}; picking one inserts its prompt into the composer
 * (visible and editable — the skill never fires invisibly). /skillify saves
 * the current thread's asks as a new skill via one server-side LLM call.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "")

export interface UserSkill {
  id: string
  name: string
  prompt: string
  scope: "user" | "global"
  own: boolean
  createdAt?: string
}

export function useSkills() {
  return useQuery({
    queryKey: ["skills"],
    queryFn: async (): Promise<{ skills: UserSkill[] }> => {
      const r = await fetch(`${BASE}/api/skills`, { credentials: "include" })
      if (!r.ok) throw new Error("Failed to load skills")
      return r.json()
    },
    staleTime: 60_000,
  })
}

export function useSkillify() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({ threadId, name }: { threadId: string; name?: string }): Promise<UserSkill> => {
      const r = await fetch(`${BASE}/api/skills/skillify`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ threadId, ...(name ? { name } : {}) }),
      })
      const json = (await r.json().catch(() => null)) as (UserSkill & { error?: string }) | null
      if (!r.ok) throw new Error(json?.error ?? "Couldn't save this conversation as a skill")
      return json as UserSkill
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["skills"] }),
  })
}

export function useDeleteSkill() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({ id }: { id: string }) => {
      const r = await fetch(`${BASE}/api/skills/${id}`, { method: "DELETE", credentials: "include" })
      if (!r.ok) throw new Error("Couldn't delete the skill")
      return r.json()
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["skills"] }),
  })
}
