import { describe, expect, it, vi } from "vitest";
import { criticalPool, pool } from "@workspace/db";

describe("PostgreSQL idle client recovery", () => {
  it("handles and logs idle-client errors on both shared pools", () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(pool.listenerCount("error")).toBe(1);
    expect(criticalPool.listenerCount("error")).toBe(1);

    expect(() => pool.emit("error", new Error("shared idle client dropped"))).not.toThrow();
    expect(() => criticalPool.emit("error", new Error("critical idle client dropped"))).not.toThrow();
    expect(errorLog).toHaveBeenCalledTimes(2);
  });
});