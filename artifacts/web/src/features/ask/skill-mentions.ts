/**
 * @-mentions for skills in the composer: typing "@" (optionally followed by
 * a prefix) surfaces the user's skills; picking one replaces the @token with
 * the skill's PROMPT — same transparency rule as the + menu, the instruction
 * always lands visibly in the box before sending.
 */
import type { UserSkill } from "./skills-api"

/** The trailing @token being typed, or null. "@wee" → "wee", "@" → "". */
export function atTokenOf(input: string): string | null {
  const m = /(?:^|\s)@([\w-]*)$/.exec(input)
  return m ? m[1]! : null
}

/** Skills matching the token, name-prefix first, then substring; max 6. */
export function matchSkills(skills: UserSkill[], token: string): UserSkill[] {
  const t = token.toLowerCase()
  const prefix = skills.filter((s) => s.name.toLowerCase().startsWith(t))
  const rest = skills.filter((s) => !prefix.includes(s) && s.name.toLowerCase().includes(t))
  return [...prefix, ...rest].slice(0, 6)
}

/** The input with its trailing @token replaced by the skill's prompt. */
export function applyMention(input: string, skill: UserSkill): string {
  return input.replace(/(^|\s)@[\w-]*$/, (_m, lead: string) => `${lead}${skill.prompt}`)
}
