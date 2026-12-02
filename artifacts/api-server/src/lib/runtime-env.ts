/**
 * Which Munim environment this process IS — "prod", "dev" or "local" — for
 * anything that has to be told apart in a store the environments SHARE.
 *
 * NODE_ENV cannot do this job: the prod Fly app runs "production" and the dev
 * Fly app "development", the same value a laptop has, so a laptop test and a
 * dev-Fly test would land in one bucket. Fly sets FLY_APP_NAME on every
 * machine, and the two api-server apps have fixed names (fly.intelligence-
 * prod.toml → munim-intelligence, fly.intelligence-dev.toml → munim-dev), so
 * that is the signal; MUNIM_ENV overrides it for anything unusual (a third
 * app, a one-off machine). Anything else — no Fly, no override — is "local".
 *
 * First consumer: the LLM-usage ledger (features/ask/llm-usage-ledger.ts),
 * because dev and prod write to ONE Neon database and the spend has to be
 * readable per environment (10-Sep-2026).
 */
export type MunimEnv = "prod" | "dev" | "local" | (string & {});

const FLY_APP_ENV: Record<string, MunimEnv> = {
  "munim-intelligence": "prod",
  "munim-dev": "dev",
};

export function munimEnv(): MunimEnv {
  const explicit = process.env.MUNIM_ENV?.trim();
  if (explicit) return explicit;
  const app = process.env.FLY_APP_NAME?.trim();
  if (app) return FLY_APP_ENV[app] ?? app;
  return "local";
}
