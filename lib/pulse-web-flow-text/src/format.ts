/**
 * The one number formatter the Web Flow pulse text needs, duplicated
 * verbatim from api-server's `card-canvas.ts` (`inr`) rather than imported
 * from it: card-canvas.ts registers canvas fonts at module load
 * (`@napi-rs/canvas`, `node:fs`), which cannot load in a browser bundle, so
 * nothing in this package may import that module.
 *
 * This is the ONE intentional duplicate this package carries, and it exists
 * only because card-canvas.ts is Node-only. Everything else — the model
 * shapes and the message text itself — has exactly one definition, in this
 * package, imported by both the server (cards/web-flow-live-watch.ts,
 * cards/web-flow-close.ts) and the client (CardRenderers.tsx), which is the
 * whole point of this package existing.
 */
export function inr(value: number): string {
  const v = Math.round(value);
  const a = Math.abs(v);
  const sign = v < 0 ? "−" : "";
  if (a >= 1_00_00_000) {
    const cr = a / 1_00_00_000;
    return `${sign}₹${cr >= 10 ? cr.toFixed(1) : cr.toFixed(2)}Cr`;
  }
  if (a >= 1_00_000) {
    const l = a / 1_00_000;
    if (l >= 99.95) return `${sign}₹${(a / 1_00_00_000).toFixed(2)}Cr`;
    return `${sign}₹${l.toFixed(1)}L`;
  }
  if (a >= 1_000) return `${sign}₹${(a / 1_000).toFixed(1)}k`;
  return `${sign}₹${a}`;
}
