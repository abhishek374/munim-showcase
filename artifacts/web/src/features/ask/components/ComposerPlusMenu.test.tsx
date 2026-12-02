/**
 * The composer + menu (M365-pattern). What must not drift: picking a skill
 * INSERTS its prompt (transparent — never fires invisibly), attach still
 * reaches the file input, skillify is gated on having a conversation, and
 * only the user's own skills offer delete.
 *
 * Driven with user-event (Radix menus ignore bare fireEvent clicks in jsdom);
 * jsdom also lacks pointer-capture APIs, stubbed below or Radix self-closes.
 */
import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { ComposerPlusMenu } from "./ComposerPlusMenu"
import type { UserSkill } from "../skills-api"

beforeAll(() => {
  Element.prototype.hasPointerCapture = Element.prototype.hasPointerCapture ?? (() => false)
  Element.prototype.setPointerCapture = Element.prototype.setPointerCapture ?? (() => {})
  Element.prototype.releasePointerCapture = Element.prototype.releasePointerCapture ?? (() => {})
})

const skills: UserSkill[] = [
  { id: "11111111-1111-4111-8111-111111111111", name: "Weekly funnel", prompt: "Show the funnel weekly.", scope: "user", own: true },
  { id: "22222222-2222-4222-8222-222222222222", name: "Store scorecard", prompt: "Scorecard all stores.", scope: "global", own: false },
]

async function openMenu(over: Partial<Parameters<typeof ComposerPlusMenu>[0]> = {}) {
  const user = userEvent.setup()
  const handlers = {
    onPickFiles: vi.fn(),
    onUseSkill: vi.fn(),
    onSkillify: vi.fn(),
    onDeleteSkill: vi.fn(),
  }
  render(<ComposerPlusMenu skills={skills} canSkillify {...handlers} {...over} />)
  await user.click(screen.getByTestId("button-plus"))
  return { user, handlers }
}

async function openSkills(over: Partial<Parameters<typeof ComposerPlusMenu>[0]> = {}) {
  const ctx = await openMenu(over)
  await ctx.user.click(screen.getByTestId("menu-skills"))
  await screen.findByTestId("menu-skillify")
  return ctx
}

describe("ComposerPlusMenu", () => {
  it("offers attach, skills, and a disabled connectors placeholder", async () => {
    const { user, handlers } = await openMenu()
    expect(screen.getByTestId("menu-connectors").getAttribute("data-disabled")).not.toBeNull()
    await user.click(screen.getByTestId("menu-attach"))
    expect(handlers.onPickFiles).toHaveBeenCalled()
  })

  it("lists skills and picking one hands it back (prompt insertion, not firing)", async () => {
    const { handlers } = await openSkills()
    // fireEvent, not user-event: in jsdom every coordinate is 0, so
    // user-event's pointer path exits Radix's submenu "safe area" and the
    // sub closes before the click lands.
    fireEvent.click(screen.getByTestId("skill-11111111-1111-4111-8111-111111111111"))
    expect(handlers.onUseSkill).toHaveBeenCalledWith(expect.objectContaining({ name: "Weekly funnel" }))
  })

  it("offers delete only on the user's own skills", async () => {
    await openSkills()
    expect(screen.getByLabelText("Delete skill Weekly funnel")).toBeTruthy()
    expect(screen.queryByLabelText("Delete skill Store scorecard")).toBeNull()
  })

  it("gates skillify on having a conversation", async () => {
    await openSkills({ canSkillify: false })
    expect(screen.getByTestId("menu-skillify").getAttribute("data-disabled")).not.toBeNull()
  })
})
