/**
 * adapt(raw) -> the Sales snapshot grid, from trading/day at two grains.
 *
 * Windows and aggregation come from @workspace/board-grammar — the SAME
 * functions SalesBoard calls in the browser. That is deliberate, and it is the
 * only reason the digest's React table and the WhatsApp PNG can be trusted to
 * agree: there is one implementation of "what is the last seven days", not two
 * that match today and drift the first time someone edits one of them.
 *
 * This card declares trading/day twice (grain=network and grain=channel), which
 * is precisely the case pick() now refuses — hence pickWhere.
 */

import { buildSnapshotModel, type TradingRow } from "@workspace/board-grammar";
import { pickWhere, type ResolvedSource } from "../card-models.js";
import type { TileSalesSnapshotModel } from "../cards/tile-sales-snapshot.js";

interface TradingDay {
  latest: string;
  rows: TradingRow[];
}

/** The channel grain's two synthetic store ids. */
const RETAIL = "STORES";
const WEB = "web";

export function adaptTileSalesSnapshot(sources: ResolvedSource[]): TileSalesSnapshotModel {
  const network = pickWhere(sources, "trading/day", { grain: "network" }) as TradingDay;
  const channel = pickWhere(sources, "trading/day", { grain: "channel" }) as TradingDay;

  const netRows = network.rows ?? [];
  const chanRows = channel.rows ?? [];
  const retailRows = chanRows.filter((r) => r.storeId === RETAIL);
  const webRows = chanRows.filter((r) => r.storeId === WEB);

  return buildSnapshotModel(
    network.latest,
    netRows,
    retailRows,
    webRows,
  ) as TileSalesSnapshotModel;
}
