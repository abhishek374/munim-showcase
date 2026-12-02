/**
 * The composer's + menu — the M365 add-in's pattern (Abhishek's reference,
 * 30-Aug screenshot): one entry point that fans out to attachments, Skills,
 * and (later) connectors. Replaces the bare paperclip.
 *
 * Skills behavior is deliberately TRANSPARENT: picking a skill inserts its
 * prompt into the composer for the user to see, edit, and send — it never
 * fires a hidden instruction. Deleting is offered only on skills the user
 * owns; global skills are read-only here.
 */
import { FileSpreadsheet, Globe, Paperclip, Plus, Sparkles, Trash2 } from "lucide-react"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import type { UserSkill } from "../skills-api"

export function ComposerPlusMenu({
  disabled,
  skills,
  canSkillify,
  skillifyPending,
  onPickFiles,
  onUseSkill,
  onSkillify,
  onDeleteSkill,
  defaultOpen,
  skillsDefaultOpen,
}: {
  disabled?: boolean
  skills: UserSkill[]
  /** A thread with at least one exchange exists — /skillify has material. */
  canSkillify: boolean
  skillifyPending?: boolean
  /** Omit where the composer has no upload path (the board dock) — the
   *  files item then simply doesn't render, instead of dead-clicking. */
  onPickFiles?: () => void
  onUseSkill: (skill: UserSkill) => void
  onSkillify: () => void
  onDeleteSkill: (skill: UserSkill) => void
  /** Test hooks: Radix menus don't open from synthetic clicks in jsdom. */
  defaultOpen?: boolean
  skillsDefaultOpen?: boolean
}) {
  return (
    <DropdownMenu defaultOpen={defaultOpen}>
      <DropdownMenuTrigger asChild>
        <button
          disabled={disabled}
          aria-label="Add to this question"
          title="Attach files, or use a saved skill"
          data-testid="button-plus"
          className="shrink-0 rounded-[10px] p-2 disabled:opacity-50"
          style={{ color: "var(--mut)" }}
        >
          <Plus className="w-4 h-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-[230px]">
        {onPickFiles && (
          <DropdownMenuItem onClick={onPickFiles} data-testid="menu-attach">
            <Paperclip className="w-3.5 h-3.5 mr-2" />
            Add files or photos
          </DropdownMenuItem>
        )}
        <DropdownMenuSub defaultOpen={skillsDefaultOpen}>
          <DropdownMenuSubTrigger data-testid="menu-skills">
            <Sparkles className="w-3.5 h-3.5 mr-2" />
            Skills
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-[260px] max-h-[320px] overflow-y-auto">
            {skills.length === 0 && (
              <DropdownMenuLabel className="text-[11px] font-normal" style={{ color: "var(--mut2)" }}>
                No skills yet — save one from a conversation below.
              </DropdownMenuLabel>
            )}
            {skills.map((skill) => (
              <DropdownMenuItem
                key={skill.id}
                onClick={() => onUseSkill(skill)}
                data-testid={`skill-${skill.id}`}
                title={skill.prompt}
                className="flex items-start gap-2"
              >
                <span className="flex-1 min-w-0">
                  <span className="block truncate text-[12.5px]">{skill.name}</span>
                  <span className="block truncate text-[10.5px]" style={{ color: "var(--mut2)" }}>
                    {skill.scope === "global" ? "Global" : "Yours"} · {skill.prompt}
                  </span>
                </span>
                {skill.own && skill.scope === "user" && (
                  <button
                    aria-label={`Delete skill ${skill.name}`}
                    onClick={(e) => {
                      e.stopPropagation()
                      e.preventDefault()
                      onDeleteSkill(skill)
                    }}
                    className="shrink-0 p-0.5 rounded"
                    style={{ color: "var(--mut2)" }}
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                )}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={!canSkillify || skillifyPending}
              onClick={onSkillify}
              data-testid="menu-skillify"
            >
              <FileSpreadsheet className="w-3.5 h-3.5 mr-2" />
              {skillifyPending ? "Saving this conversation…" : "Save this conversation as a skill"}
            </DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        {/* Placeholder, honest about its state — the Google Drive connector
            lands here (tracker: OpenItems 27-Aug, Drive read for Ask). */}
        <DropdownMenuItem disabled data-testid="menu-connectors">
          <Globe className="w-3.5 h-3.5 mr-2" />
          Connectors — coming soon
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
