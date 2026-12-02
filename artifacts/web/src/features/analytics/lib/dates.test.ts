import { describe, expect, it } from "vitest"
import { dayRowLabel } from "./dates"
import { lastYearMonthDays } from "../components/ForecastMonths"

describe("day row labels", () => {
  it("writes an ISO day the way every other tile does", () => {
    expect(dayRowLabel("2026-10-01")).toBe("Thu 1 Oct")
  })
  it("leaves window labels alone", () => {
    expect(dayRowLabel("7-day average")).toBe("7-day average")
    expect(dayRowLabel("September · total")).toBe("September · total")
  })
})

describe("same month last year", () => {
  it("is measured on last year's calendar", () => {
    expect(lastYearMonthDays("2027-10")).toBe(31)
    expect(lastYearMonthDays("2025-02")).toBe(29)
  })
})
