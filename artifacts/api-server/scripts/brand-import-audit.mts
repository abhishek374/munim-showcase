/**
 * Multi-brand guard (docs/features/multi-brand.md): import the API server's
 * module graph with MUNIM_BRAND_AUDIT=1 and print every brand read made at
 * IMPORT time — outside any brand context. A top-level const built from
 * SEMANTIC_LAYER, getBrand() or legacyOr() freezes the default brand's answer
 * for every brand; this must report 0.
 *
 *   GEMINI_API_KEY=x DATABASE_URL=postgres://x@127.0.0.1:1/none MUNIM_BRANDS_ROOT=<root> \
 *     npx tsx scripts/brand-import-audit.mts
 */
process.env["MUNIM_BRAND_AUDIT"] = "1";
const SRC = "../src";
const ctx = await import(`${SRC}/lib/brand-context.ts`);
const mods = [
  "routes/index.ts",
  "features/pulse/index.ts",
  "features/digest/index.ts",
  "features/materializations/index.ts",
  "features/whatsapp/index.ts",
  "features/whatsapp-cloud/index.ts",
  "features/actions/index.ts",
  "brand-startup.ts",
];
let failed = 0;
for (const m of mods) {
  try {
    await import(`${SRC}/${m}`);
  } catch (e) {
    failed += 1;
    console.error("IMPORT FAIL", m, (e as Error).message);
  }
}
const stacks: string[] = ctx.brandAuditStacks();
const sites = new Map<string, number>();
for (const st of stacks) {
  const app = st
    .split("\n")
    .slice(1)
    .map((l) => l.trim())
    .filter((f) => f.includes("api-server") && !/lib[\/](brand-context|brand-profile|capabilities)\.ts/.test(f));
  const key = app.slice(0, 3).join(" <- ");
  sites.set(key, (sites.get(key) ?? 0) + 1);
}
console.log(`${stacks.length} brand reads outside a brand context at import, ${sites.size} distinct sites`);
for (const [k, n] of [...sites].sort()) console.log(`${n}x ${k}`);
process.exit(stacks.length || failed ? 1 : 0);
