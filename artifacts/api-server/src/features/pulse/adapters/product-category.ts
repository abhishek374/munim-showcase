/**
 * adapt(raw) -> ProductModel's `categories`, from `sales/categories`.
 *
 * The endpoint returns one row per date × category × channel. Everything the
 * card shows is an aggregation of those rows, done here once so the digest and
 * the image cannot disagree about what "share" or "vs 7 day" means.
 *
 * Window note: the 7-day figure EXCLUDES the latest day, per the card spec's
 * legend. The Morning Brief's "last 7 days" includes it. Same words, different
 * window, stated wherever either is computed.
 */

import type { CategoryRow, ProductModel } from "../cards/product-shared.js";
import { pick, type ResolvedSource } from "../card-models.js";

interface CategoriesResponse {
  latest: string;
  rows: Array<{
    date: string;
    category: string;
    channel: string;
    netSales: number;
  }>;
}

export function adaptProductCategory(sources: ResolvedSource[]): Pick<ProductModel, "latest" | "window7" | "categories"> {
  const raw = pick(sources, "sales/categories") as CategoriesResponse;
  const rows = raw.rows ?? [];

  const days = [...new Set(rows.map((r) => r.date))].sort();
  const latest = raw.latest ?? days[days.length - 1];
  const i = days.indexOf(latest);
  const d7 = days.slice(Math.max(i - 7, 0), i);
  const d7set = new Set(d7);

  const isWeb = (channel: string) => channel === "web" || channel === "online";

  const acc = new Map<string, { y: number; yWeb: number; w: number; wWeb: number }>();
  const bump = (cat: string) => {
    if (!acc.has(cat)) acc.set(cat, { y: 0, yWeb: 0, w: 0, wWeb: 0 });
    return acc.get(cat)!;
  };

  for (const r of rows) {
    const a = bump(r.category);
    if (r.date === latest) {
      a.y += r.netSales;
      if (isWeb(r.channel)) a.yWeb += r.netSales;
    } else if (d7set.has(r.date)) {
      a.w += r.netSales;
      if (isWeb(r.channel)) a.wWeb += r.netSales;
    }
  }

  const n = d7.length || 1;
  const yTotal = [...acc.values()].reduce((s, a) => s + a.y, 0);
  // The 7-day side is a DAILY AVERAGE, so it is comparable with one day.
  const wTotal = [...acc.values()].reduce((s, a) => s + a.w, 0) / n;

  const categories: CategoryRow[] = [...acc.entries()]
    .map(([name, a]) => {
      const wDay = a.w / n;
      const wWebDay = a.wWeb / n;
      return {
        name,
        yest: a.y,
        sharePct: yTotal ? (a.y / yTotal) * 100 : 0,
        shr7Pct: wTotal ? (wDay / wTotal) * 100 : 0,
        delta7Pct: wDay ? (a.y / wDay - 1) * 100 : null,
        deltaRupees: a.y - wDay,
        webYestPct: a.y ? (a.yWeb / a.y) * 100 : 0,
        web7Pct: wDay ? (wWebDay / wDay) * 100 : 0,
      };
    })
    .sort((x, y) => y.yest - x.yest);

  return {
    latest,
    window7: d7.length ? [d7[0], d7[d7.length - 1]] : null,
    categories,
  };
}
