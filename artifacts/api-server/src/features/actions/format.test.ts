/** inr() — the server mirror of the client's BoardChrome inr(); a negative reads "−₹71.0k". */
import { describe, expect, it } from "vitest";
import { inr } from "./format.js";

describe("inr", () => {
  it("prints a negative with a real minus before the symbol, at every tier", () => {
    expect(inr(-71_000)).toBe("−₹71.0k");
    expect(inr(-483)).toBe("−₹483");
    expect(inr(-2_50_000)).toBe("−₹2.5L");
    expect(inr(-3_20_00_000)).toBe("−₹3.20Cr");
  });

  it("keeps positives, zero and the tier promotion as they were", () => {
    expect(inr(71_000)).toBe("₹71.0k");
    expect(inr(999.5)).toBe("₹1.0k");
    expect(inr(99_950)).toBe("₹1.0L");
    expect(inr(0)).toBe("₹0");
    expect(inr(-0.4)).toBe("₹0");
    expect(inr(null)).toBe("—");
  });
});
