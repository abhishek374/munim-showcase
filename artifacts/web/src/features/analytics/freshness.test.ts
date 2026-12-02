import { describe, expect, it } from "vitest"
import { dataAsOfLabel, hourlyCutLabel } from "./freshness"

const F = {
  dataThrough: "2026-10-02T00:00:00+05:30",
  lastDay: "2026-10-01",
  lastSyncAt: "2026-10-02T03:23:09Z",
  timezone: "Asia/Kolkata",
  notSyncedFrom: "2026-10-02T00:00:00+05:30",
}

describe("freshness labels (d2c contract §1, live slice)", () => {
  it("the board header says how far the settled data and today's live hours reach", () => {
    expect(dataAsOfLabel(F)).toBe("Data as of 1 Oct · synced 2 Oct 08:53")
    expect(dataAsOfLabel({ ...F, liveThrough: "2026-10-02T14:00:00+05:30" })).toBe(
      "Data as of 1 Oct · today live to 2 Oct 14:00 · synced 2 Oct 08:53",
    )
  })

  it("an hourly tile names its cut, and says live when today is the live slice", () => {
    expect(hourlyCutLabel({ nowHour: 24, dayComplete: true, date: "2026-10-01" })).toBe("1 Oct, whole day")
    expect(hourlyCutLabel({ nowHour: 16, date: "2026-10-01" })).toBe("by 16:00")
    expect(
      hourlyCutLabel({ nowHour: 14, dayComplete: false, date: "2026-10-02", live: { day: "2026-10-02", through: "2026-10-02T14:00:00+05:30" } }),
    ).toBe("live, by 14:00")
  })
})
