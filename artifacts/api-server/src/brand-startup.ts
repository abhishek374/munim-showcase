/**
 * Per-brand rows at start-up and after a brand refresh (multi-brand).
 *
 * app.ts's seed chain runs once, as the default brand (the demo on prod) —
 * exactly what it did before. Every OTHER brand this deployment holds gets the
 * same per-brand rows here, each inside its own brand context so they carry
 * that brand's client_id and see its capabilities: the built-in boards its data
 * can feed, its targets (none for a Shopify brand), the registry pulses
 * (published disabled; nothing sends until someone turns one on) and its
 * metric dictionary.
 */
import { logger } from "./lib/logger.js";
import { defaultBrandId, knownBrandIds, runWithBrand } from "./lib/brand-context.js";
import { seedBuiltinBoards } from "./features/boards/index.js";
import { seedTargets } from "./features/analytics/data/targets.js";
import { seedPulses } from "./features/pulse/index.js";
import { seedMetricDictionary } from "./features/ask/index.js";

/** The current brand's rows. Idempotent; never throws. */
export async function seedBrandRows(): Promise<void> {
  try {
    await seedBuiltinBoards();
    await seedTargets();
    await seedPulses();
    // The brand's own metric dictionary (labels, owners, status), from its own semantic layer.
    await seedMetricDictionary();
  } catch (err) {
    logger.error({ err }, "brand seed failed — the brand's built-in boards or pulses may be missing until the next start");
  }
}

/** Every brand other than the default one (whose rows app.ts's chain seeds). */
export async function seedOtherBrands(): Promise<void> {
  const def = defaultBrandId();
  for (const id of knownBrandIds()) {
    if (id === def) continue;
    await runWithBrand(id, async () => {
      await seedBrandRows();
      logger.info({ brandId: id }, "brand rows seeded");
    });
  }
}
