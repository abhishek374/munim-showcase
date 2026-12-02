import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resetBrandCache } from "../../lib/brand-profile.js";
import { buildCanonicalKey, snapshotKeyPrefix } from "./board-catalog.js";

// Dev and prod share one Neon and one bucket credential, and the read-through
// stale chain serves the newest readable row for a key whatever its data
// version — so a brand deployment's snapshot keys must never equal a legacy one's.
const FIXTURE = path.resolve(import.meta.dirname, "../../../test-fixtures/brand-shopify");

function useBrand(dir: string | null) {
  if (dir) process.env["MUNIM_BRAND_DIR"] = dir;
  else delete process.env["MUNIM_BRAND_DIR"];
  resetBrandCache();
}

afterEach(() => useBrand(null));

describe("snapshot key namespace", () => {
  it("legacy keys are unchanged byte for byte", () => {
    useBrand(null);
    expect(snapshotKeyPrefix()).toBe("");
    expect(buildCanonicalKey("sales/summary", "window=7")).toBe("v3:sales/summary?window=7");
    expect(buildCanonicalKey("sales/summary", "")).toBe("v3:sales/summary");
  });

  it("a brand folder namespaces every key by brand id", () => {
    useBrand(FIXTURE);
    expect(snapshotKeyPrefix()).toBe("brand:t_acme:");
    expect(buildCanonicalKey("sales/summary", "window=7")).toBe("brand:t_acme:v3:sales/summary?window=7");
  });
});
