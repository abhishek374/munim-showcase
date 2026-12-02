/**
 * The built-in boards the public demo shows (Boards tab and Products tab). No imports, so the web
 * app's demo-fixture test can read the same list the API serves.
 */
export const DEMO_BOARDS = ["sales-hourly", "product-catalogue"] as const;

/**
 * The sample cards the demo renders with Munim's own pulse renderers (scripts/render-demo-pulse.ts)
 * and serves at /api/demo/pulse/<file>.png. The Munim Intelligence website shows these images, so
 * it carries no copy of Munim's screens: a Munim card change reaches it through demo:refresh.
 */
export const DEMO_CARDS = [
  { file: "morning-brief", pulse: "brief", card: "bn" },
  // Card 2 of the same 09:00 message: the store scorecard card 1 points to ("see card 2").
  { file: "morning-brief-2", pulse: "brief", card: "bs" },
  { file: "catalogue-health", pulse: "product", card: "ph" },
  { file: "top-contributors", pulse: "product", card: "pc" },
] as const;
