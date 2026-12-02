/**
 * The settling line (5-Oct-2026). When an answer says recent days are still
 * settling, it adds ONE short code-built line with a number from the brand's
 * own data, so "still settling" is evidence, not a disclaimer:
 *
 *   Settling: orders from 17 Sep can still change — over the last 90 days,
 *   78% of refunds arrived within 15 days of the order.
 *
 * The share is computed by the data service (a derived query over
 * fact_returns joined to fact_order: days from the order to the refund), never
 * by the LLM. Brand mode only (legacy data has no fact_order). No line when
 * the answer makes no settling claim, when no window of this turn reaches the
 * settling days (an unsupported claim stays for the issue check to flag), or
 * when the query fails or finds no refunds.
 *
 * Follow-up (hardening): register the refund-lag share as a metric so the
 * page and Ask read one computation, and read the tenant's settling days from
 * capabilities.json freshness instead of the 15-day default.
 */
import type { BrandCapabilities } from "@workspace/board-grammar";
import { logger } from "../../lib/logger.js";
import { currentBrandId } from "../../lib/brand-context.js";
import { DATA_SVC } from "./config.js";
import type { MetricResult } from "./metric-tool.js";

/** d2c's orders settling window (shopify-metrics.ts SETTLING): 15 days unless the tenant sets another. */
export const SETTLING_DAYS_DEFAULT = 15;
/** How far back the refund lags are read. */
export const SETTLING_LOOKBACK_DAYS = 90;

const CODE_LINE = /^(?:Data note:|_?Data as of|Window:|Convention:|Counted as:|Definition:|Returns:|Settling:|Read as:|Included:|Baseline:|Offsets:|Checked:)/;
/** The answer says recent figures may still change. */
const SETTLING_CLAIM = /\b(?:still settling|settling (?:window|period|days)|(?:can|may|could|will) still change|not (?:yet )?final|yet to settle|unsettled|still (?:maturing|coming in))\b/i;

/** True when the answer's prose (not a code-built line) says days are still settling. */
export function claimsSettling(answer: string): boolean {
  return answer
    .split(/\n{2,}/)
    .some((p) => !CODE_LINE.test(p.trim()) && SETTLING_CLAIM.test(p));
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** The first day that may still change: the settling days ending on the latest data day. */
export function settlingFromDay(edge: string, days = SETTLING_DAYS_DEFAULT): string {
  return addDays(edge, -(days - 1));
}

/** Some window of this turn ends on or after the first settling day. */
export function reachesSettlingDays(gathered: Pick<MetricResult, "status" | "window">[], from: string): boolean {
  return gathered.some((r) => r.status === "ok" && !!r.window?.end && r.window.end >= from);
}

/** The data service query: of the refunds recorded in the look-back, how many came within `days` of their order. */
export function refundLagQuery(days = SETTLING_DAYS_DEFAULT, lookback = SETTLING_LOOKBACK_DAYS): Record<string, unknown> {
  return {
    steps: [
      {
        name: "refund_lag",
        from: "fact_returns",
        dateRange: { lastNDays: lookback },
        joins: [{ to: "fact_order", on: ["order_id"], select: ["order_date"] }],
        compute: [{ name: "lag_days", expr: { fn: "date_diff_days", args: ["order_date", "return_date"] } }],
        where: [{ column: "order_date", op: "is_not_null" }],
        measures: [
          { name: "refunds", agg: "COUNT" },
          { name: "within", agg: "COUNT", where: [{ column: "lag_days", op: "lte", value: days }] },
        ],
      },
    ],
  };
}

export interface RefundLag {
  refunds: number;
  within: number;
  pct: number;
}

/** Read the first row of a /data/metric reply into a share; null when there is nothing to say. */
export function parseRefundLag(body: unknown): RefundLag | null {
  const b = body as { series?: Record<string, unknown>[]; status?: string } | null;
  const row = Array.isArray(b?.series) ? b!.series[0] : undefined;
  const refunds = Number(row?.["refunds"]);
  const within = Number(row?.["within"]);
  if (!Number.isFinite(refunds) || !Number.isFinite(within) || refunds <= 0 || within < 0 || within > refunds) return null;
  return { refunds, within, pct: Math.round((within / refunds) * 100) };
}

const cache = new Map<string, RefundLag | null>();

/** Test seam. */
export function clearSettlingCache(): void {
  cache.clear();
}

/** The refund-lag share for the current brand and data day, cached per brand and day. Never throws. */
export async function refundLagShare(edge: string, days = SETTLING_DAYS_DEFAULT, fetcher: typeof fetch = fetch): Promise<RefundLag | null> {
  const key = `${currentBrandId()}|${edge}|${days}`;
  if (cache.has(key)) return cache.get(key)!;
  let out: RefundLag | null = null;
  try {
    const r = await fetcher(`${DATA_SVC}/data/metric`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ spec: { kind: "derived", query: refundLagQuery(days) }, raw: true }),
      signal: AbortSignal.timeout(8000),
    });
    out = r.ok ? parseRefundLag(await r.json()) : null;
    if (!r.ok) logger.info({ status: r.status }, "settling-line: refund lag query refused — no settling line");
  } catch (err) {
    logger.info({ err: String((err as Error)?.message ?? err) }, "settling-line: refund lag query failed — no settling line");
    return null;
  }
  if (cache.size > 100) cache.clear();
  cache.set(key, out);
  return out;
}

const dayWords = (iso: string) => `${Number(iso.slice(8, 10))} ${MONTHS[Number(iso.slice(5, 7)) - 1]}`;

/** The line itself. */
export function settlingLineText(from: string, lag: RefundLag, days = SETTLING_DAYS_DEFAULT, lookback = SETTLING_LOOKBACK_DAYS): string {
  return `Settling: orders from ${dayWords(from)} can still change — over the last ${lookback} days, ${lag.pct}% of refunds arrived within ${days} days of the order.`;
}

/**
 * The settling line for this answer, or null. Brand mode only; the claim must
 * be in the prose and supported by a window that reaches the settling days.
 */
export async function settlingLine(
  answer: string,
  gathered: Pick<MetricResult, "status" | "window">[],
  edge: string | null,
  caps: BrandCapabilities | null | undefined,
  fetcher: typeof fetch = fetch,
): Promise<string | null> {
  if (!caps || !edge || !answer || /^Settling:/m.test(answer) || !claimsSettling(answer)) return null;
  const from = settlingFromDay(edge);
  if (!reachesSettlingDays(gathered, from)) return null;
  const lag = await refundLagShare(edge, SETTLING_DAYS_DEFAULT, fetcher);
  return lag ? settlingLineText(from, lag) : null;
}
