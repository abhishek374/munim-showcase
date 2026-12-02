import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@testing-library/react"

vi.mock("@/context/AuthContext", () => ({ useAuth: () => ({ user: null, logout: vi.fn() }) }))

import { InstallAppItem } from "./Sidebar"

afterEach(() => {
  window.__munimInstall = null
})

describe("InstallAppItem", () => {
  it("shows this browser's steps when the browser has no install prompt", () => {
    render(<InstallAppItem />)
    fireEvent.click(screen.getByRole("button", { name: "Install the app" }))
    expect(screen.getByText(/install icon at the right end of the address bar/)).toBeInTheDocument()
  })

  it("uses the browser's install prompt when there is one, then hides", async () => {
    const prompt = vi.fn(async () => {})
    const e = Object.assign(new Event("beforeinstallprompt"), { prompt, userChoice: Promise.resolve({ outcome: "accepted" as const }) })
    window.__munimInstall = e
    render(<InstallAppItem />)
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Install the app" }))
    })
    expect(prompt).toHaveBeenCalledOnce()
    expect(screen.queryByTestId("install-app")).toBeNull()
  })
})
