/**
 * Founder phone review (20-Nov-2026): pinch-zoom did nothing on Android, and
 * "/boards" was a bare 404 with no way on.
 */
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { render, screen } from "@testing-library/react"
import { describe, it, expect } from "vitest"
import NotFound from "./not-found"

describe("phone navigation rules", () => {
  it("the viewport tag never blocks pinch-zoom", () => {
    const html = readFileSync(resolve(__dirname, "../../index.html"), "utf-8")
    const tag = html.match(/<meta name="viewport"[^>]*>/)?.[0] ?? ""
    expect(tag).toContain("width=device-width")
    expect(tag).not.toMatch(/maximum-scale|user-scalable/)
  })

  it("App routes a bare /boards to a page instead of the 404", () => {
    const app = readFileSync(resolve(__dirname, "../App.tsx"), "utf-8")
    expect(app).toMatch(/<Route path="\/boards"><Redirect to="\/boards\/actions" \/><\/Route>/)
  })

  it("the 404 offers a way on", () => {
    render(<NotFound />)
    expect(screen.getByRole("link", { name: "Go to Ask" }).getAttribute("href")).toBe("/ask")
    expect(screen.getByRole("link", { name: "Actions across boards" }).getAttribute("href")).toBe("/boards/actions")
  })
})
