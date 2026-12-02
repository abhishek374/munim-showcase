/**
 * "How many of last month's customers came back?" for a brand folder —
 * `v4_customer_day.customers_came_back`, through the data service's
 * `customers_came_back` registry function (metrics/input_metrics.py,
 * METRICS.md "Customers who came back").
 *
 * The 2-Oct brand eval (f08) found no registered metric could say it: the
 * question needs one window's customers and their visits in the NEXT window,
 * which no mask→group→aggregate spec expresses, so Ask answered with in-month
 * repeat customers instead. The function is in the base registry; the
 * semantic entry is added in brand mode only, so the legacy planner prompt
 * stays byte-identical (dump-prompts --diff). The capability gate makes it
 * available iff the brand's `flags.has_customer_ids` is true, unless
 * capabilities.json lists it itself (capability-gate.ts FLAG_DERIVED).
 *
 * Kept out of schema.ts so the Python schema parser (scripts/schema_specs.py)
 * and the goldens keep reading the legacy literals.
 */
import type { LoadedBrand } from "../../../lib/brand-profile.js";
import type { MetricDef, SemanticLayer } from "./schema.js";

export const CUSTOMER_RETURN_TABLE = "v4_customer_day";

/** Brand mode: "first-ever" can only mean first within the order history the store synced. */
export const SYNCED_HISTORY =
  "fresh / first-time / repeat and came-back are judged within the order history synced from the store (customers_came_back returns history_from, its first day), not the customer's whole life with the brand: a 'fresh' customer may have bought before the sync began — say so in the answer whenever a repeat, fresh or came-back count is quoted";

export const CUSTOMERS_CAME_BACK: MetricDef = {
  name: "customers_came_back",
  displayName: "Customers Who Came Back",
  formulaDescription:
    "Of the distinct identified customers who bought in the window (the cohort), how many bought again in the period right after it — the next calendar month for dateRange {calendarMonths: 1}, else the next equal run of days — up to the latest day on record. Returns ONE row: cohort_customers, came_back, came_back_pct, cohort_from/to, follow_up_from/to, follow_up_partial (true when the data ends inside the follow-up period — say so). Pass the COHORT window: \"last month's customers\" = {calendarMonths: 1}; \"last week's\" = {lastNDays: 7, offsetDays: 7}. A window ending on the latest day is not computable (nothing after it yet). Network grain; no dimension or filter.",
  unit: "customers",
  baselineRule: "vs the same metric for the cohort one period earlier (offsetMonths 1 / offsetDays N)",
  spec: { kind: "registry", fn: "customers_came_back" },
  gotchas: [
    "This is the cross-period return count. In-month repeat customers (customer_type = 'repeat' on identified_customers) answer a different question — customers whose visit in the window was not their first ever",
    "came_back is out of cohort_customers, a distinct count: never add it to anything or compare it with summed segment counts",
  ],
};

/**
 * Fix 2 (6-Oct-2026, PilotStore Ask s4): "repeat customer share" has two readings
 * and the registry held only the share of SALES (v4_input_metrics
 * .repeat_customer_share, 8.0% on the last 30 days to 1 Oct) under a
 * customer-share name; the head count (183 of 3,165 customers = 5.8%) was never
 * fetched. This is the head count, and the sales share is renamed so the two
 * cannot be confused.
 */
export const REPEAT_CUSTOMER_COUNT_SHARE: MetricDef = {
  name: "repeat_customer_count_share",
  displayName: "Repeat Customers (% of customers)",
  formulaDescription:
    "Of the DISTINCT identified customers who bought in the window, the % who had bought on an earlier day (before the window or earlier inside it) — a share of CUSTOMERS, each customer counted once. Returns ONE row: customers, repeat_customers, value (the %), window_from/to, history_from. Use it for \"repeat customer share / % of customers who are repeat\"; the share of SALES from repeat customers is v4_input_metrics.repeat_customer_share. Network grain; no dimension or filter.",
  unit: "%",
  baselineRule: "vs the same metric one period earlier (offsetDays N)",
  spec: { kind: "registry", fn: "repeat_customer_count_share" },
  gotchas: [
    "A share of customers, not of sales or orders: give repeat_customers of customers with it",
    "Customer-day grain: two orders on the same day are one visit, so a first-time customer who ordered twice on one day is not repeat",
  ],
};

/** The sales share's brand-mode name: says what it is a share of. */
export const REPEAT_SALES_SHARE_NAME = "Repeat Customers' Share of Sales (%)";

/** The base layer plus customers_came_back on v4_customer_day; legacy (no brand) returns `base` itself. */
export function applyCustomerReturn(base: SemanticLayer, brand: LoadedBrand | null): SemanticLayer {
  if (!brand) return base;
  const table = base.tables[CUSTOMER_RETURN_TABLE];
  if (!table || table.metrics.some((m) => m.name === CUSTOMERS_CAME_BACK.name)) return base;
  const inputs = base.tables["v4_input_metrics"];
  return {
    ...base,
    tables: {
      ...base.tables,
      [CUSTOMER_RETURN_TABLE]: {
        ...table,
        metrics: [...table.metrics, structuredClone(CUSTOMERS_CAME_BACK), structuredClone(REPEAT_CUSTOMER_COUNT_SHARE)],
        sampleQuestions: [...(table.sampleQuestions ?? []), "How many of last month's customers came back this month?", "What share of my customers are repeat customers?"],
        gotchas: [...(table.gotchas ?? []), SYNCED_HISTORY],
      },
      ...(inputs
        ? {
            v4_input_metrics: {
              ...inputs,
              metrics: inputs.metrics.map((m) =>
                m.name === "repeat_customer_share"
                  ? {
                      ...m,
                      displayName: REPEAT_SALES_SHARE_NAME,
                      formulaDescription: `${m.formulaDescription} A share of SALES, not of customers: the % of customers who are repeat is v4_customer_day.repeat_customer_count_share.`,
                    }
                  : m,
              ),
            },
          }
        : {}),
    },
  };
}
