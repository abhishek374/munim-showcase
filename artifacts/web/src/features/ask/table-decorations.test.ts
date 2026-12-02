import { describe, expect, it } from "vitest"
import { dataColumns, hasImages, isDecorationKey, rowImage } from "./table-decorations"

describe("table decorations", () => {
  it("underscore keys are decorations, everything else is data", () => {
    expect(isDecorationKey("_image")).toBe(true)
    expect(isDecorationKey("SKU")).toBe(false)
    expect(dataColumns(["SKU", "_image", "Units"])).toEqual(["SKU", "Units"])
  })

  it("rowImage accepts only https urls", () => {
    expect(rowImage({ _image: "https://cdn.example.com/a.png" })).toBe("https://cdn.example.com/a.png")
    expect(rowImage({ _image: "http://cdn.example.com/a.png" })).toBeNull()
    expect(rowImage({ _image: "javascript:alert(1)" })).toBeNull()
    expect(rowImage({ _image: "" })).toBeNull()
    expect(rowImage({})).toBeNull()
  })

  it("hasImages is true when any row carries one", () => {
    expect(hasImages([{ a: 1 }, { a: 2, _image: "https://x.co/i.png" }])).toBe(true)
    expect(hasImages([{ a: 1, _image: "" }])).toBe(false)
  })
})
