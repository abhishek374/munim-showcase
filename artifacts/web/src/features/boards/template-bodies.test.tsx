/**
 * Card-library templates with a live body (6-Sep): "What needs you today" is
 * the first. Everything else keeps the metadata fallback.
 */
import { describe, expect, it } from "vitest"
import { NEEDS_YOU_TODAY_TEMPLATE_ID, templateBody } from "./template-bodies"

describe("templateBody", () => {
  it("gives the needs-you-today template a live body, by id or by vizType", () => {
    expect(templateBody({ id: NEEDS_YOU_TODAY_TEMPLATE_ID, vizType: "actions" })).not.toBeNull()
    expect(templateBody({ id: "anything", vizType: "actions" })).not.toBeNull()
  })
  it("leaves every other template on the metadata view", () => {
    expect(templateBody({ id: "network-kpis", vizType: "kpi" })).toBeNull()
    expect(templateBody({ id: "store-breakdown", vizType: "mixed" })).toBeNull()
  })
})
