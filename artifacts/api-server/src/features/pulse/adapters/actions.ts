/**
 * adapt(raw) -> ActionsAcrossBoardsModel, from the SAME v3 endpoints the four
 * boards' flagging scans read, through the SAME translate functions
 * (features/actions/scan/*), joined to the insight ledger (the `ledger:actions`
 * source card-models.ts resolves).
 *
 * The join gives each board row its lifecycle and sent state, and adds the
 * rows only the ledger holds — the holistic scan's patterns, the look-back
 * scan's window rows — so the card lists what the pane lists. Where an
 * investigation wrote a driver-derived action for an item, that line replaces
 * the endpoint's generic one (HANDOFF §19.4: never the other way round).
 *
 * Next steps ride along where the endpoint states one: Inventory & Cash's
 * summary items carry their own `action`; Web Flow's rows carry the shared
 * translation's. Sales Deep Dive and Product Catalogue state theirs in the
 * browser provider only (§10.2's copied rules — the registry scanner is what
 * retires that), so their rows print the finding and the ₹ unless the ledger
 * holds an investigated line.
 */
import type { ResolvedSource } from "../card-models.js";
import { mergeByEntity, type ActionsAcrossBoardsModel, type ActionsRow, type Delivery } from "../cards/actions-across-boards.js";
import type { InsightRow } from "../../actions/types.js";
import { translate as translateInventory, INVENTORY_AGING } from "../../actions/scan/inventory-aging.js";
import { translate as translateProduct, PRODUCT_CATALOGUE } from "../../actions/scan/product-catalogue.js";
import { translate as translateNetwork, NETWORK_PULSE, type StoreDescriptor } from "../../actions/scan/network-pulse.js";
import { translateRows as translateWebFlow, translate as translateWebFlowItems, WEB_FLOW } from "../../actions/scan/web-flow.js";
import { filterVisibleItems, isActionBoardVisible } from "../../actions/capability-filter.js";

type Params = Record<string, string | number>;

function source(sources: ResolvedSource[], endpoint: string, params?: Params): unknown {
  const hit = sources.find(
    (s) => s.endpoint === endpoint && (!params || Object.entries(params).every(([k, v]) => String(s.params[k]) === String(v))),
  );
  if (!hit) throw new Error(`Expected source "${endpoint}"${params ? ` ${JSON.stringify(params)}` : ""} but the card declared: ${sources.map((s) => s.endpoint).join(", ")}`);
  return hit.data;
}

const arr = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);

/**
 * A board's source, or an empty payload when the brand cannot see that board —
 * pulse-visibility.ts leaves such sources out so they are never requested.
 * A visible board's missing source is still the loud contract error above.
 */
function boardSource(sources: ResolvedSource[], boardSlug: string, endpoint: string, params?: Params): unknown {
  if (!isActionBoardVisible(boardSlug) && !sources.some((s) => s.endpoint === endpoint)) return {};
  return source(sources, endpoint, params);
}

/** Where a row stands against what was last sent (HANDOFF §21.4). */
export function deliveryOf(row: Pick<InsightRow, "status" | "signature" | "lastSentSignature"> | null): Delivery {
  if (!row) return "new"; // not in the ledger yet — the pass has not run since the board flagged it
  if (row.status === "recovered" || row.status === "resolved") return "recovered";
  if (!row.lastSentSignature) return "new";
  return row.lastSentSignature === row.signature ? "unchanged" : "changed";
}

export function adaptActionsAcrossBoards(sources: ResolvedSource[]): ActionsAcrossBoardsModel {
  const meta = source(sources, "meta") as { latest?: string; stores?: StoreDescriptor[] };
  const stores = source(sources, "trading/day", { grain: "store" }) as { latest?: string; rows?: unknown[] };
  const network = source(sources, "trading/day", { grain: "network" }) as { latest?: string; rows?: unknown[] };
  const forwardNet = source(sources, "forecast/network", { horizon: "forward" }) as { rows?: unknown[] };
  const storeForecast = source(sources, "forecast/stores", { horizon: "all" }) as { rows?: unknown[] };
  const targets = source(sources, "targets") as { rows?: unknown[] };
  const exceptions = boardSource(sources, PRODUCT_CATALOGUE.slug, "product/exceptions") as { items?: unknown[] };
  const inventory = boardSource(sources, INVENTORY_AGING.slug, "inventory/summary") as { empty?: boolean; items?: { headline: string; action?: string }[] };
  const web = boardSource(sources, WEB_FLOW.slug, "web-flow/summary") as { items?: unknown[] };
  // Optional: a card declared without the ledger source still renders (every row "new").
  const ledgerSrc = sources.find((s) => s.endpoint === "ledger:actions");
  const ledgerRows = arr<InsightRow>((ledgerSrc?.data as { rows?: unknown[] } | undefined)?.rows);

  const latest = network.latest ?? stores.latest ?? meta.latest ?? "";

  // Items the brand's data cannot stand behind are dropped here exactly as the
  // background pass drops them (actions/capability-filter.ts) — the card says
  // what the pane says. A pass-through in legacy mode.
  const sales = filterVisibleItems(translateNetwork({
    latest,
    stores: meta.stores ?? [],
    storeRows: arr(stores.rows) as never,
    netRows: arr(network.rows) as never,
    forwardNetRows: arr(forwardNet.rows) as never,
    storeForecastRows: arr(storeForecast.rows) as never,
    targets: arr(targets.rows) as never,
  }));
  const product = filterVisibleItems(translateProduct(arr(exceptions.items) as never));
  const invItems = inventory.empty ? [] : (inventory.items ?? []);
  const invActionByTitle = new Map(invItems.map((it) => [it.headline, it.action ?? null]));
  const inv = filterVisibleItems(translateInventory(invItems as never));
  const webItems = filterVisibleItems(translateWebFlowItems(arr(web.items) as never));
  const webActionById = new Map(translateWebFlow(arr(web.items) as never).map((r) => [r.id, r.action]));

  // The ledger, indexed two ways: by (board, item id) for the boards' rows,
  // and by key for the rows only it holds.
  const byRef = new Map<string, InsightRow>();
  for (const row of ledgerRows) for (const ref of row.itemRefs) byRef.set(`${ref.boardSlug}|${ref.itemId}`, row);

  const boardRow = (it: { boardSlug: string; boardTitle: string; itemId: string; severity: ActionsRow["severity"]; impactRupees: number; title: string }, action: string | null): ActionsRow => {
    const row = byRef.get(`${it.boardSlug}|${it.itemId}`) ?? null;
    // An investigated row's driver-derived action replaces the generic line —
    // the ledger only holds one when a checked driver explains the move.
    const investigated = row?.why != null && row.action ? row.action : null;
    return {
      boardSlug: it.boardSlug,
      boardTitle: it.boardTitle,
      severity: it.severity,
      impactInr: it.impactRupees,
      title: it.title,
      action: investigated ?? action,
      itemId: it.itemId,
      ledgerKey: row?.ledgerKey ?? null,
      signature: row?.signature ?? null,
      entity: row?.entity ?? null,
      source: "board",
      delivery: deliveryOf(row),
    };
  };

  const rows: ActionsRow[] = [
    ...sales.map((it) => boardRow(it, null)),
    ...product.map((it) => boardRow(it, null)),
    ...inv.map((it) => boardRow(it, invActionByTitle.get(it.title) ?? null)),
    ...webItems.map((it) => boardRow(it, webActionById.get(it.itemId) ?? null)),
  ];

  // Rows the ledger authored (holistic, look-back): the card lists them as the
  // pane does. Recovered ones surface once as "recovered" if they were sent.
  const boardTitle = new Map<string, string>([NETWORK_PULSE, PRODUCT_CATALOGUE, INVENTORY_AGING, WEB_FLOW].map((b) => [b.slug, b.title]));
  for (const row of ledgerRows) {
    if (row.source !== "holistic-scan" && row.source !== "lookback-scan") continue;
    if (!row.title || !row.severity) continue;
    const ref = row.itemRefs[0];
    if (!ref) continue;
    if (!isActionBoardVisible(ref.boardSlug)) continue;
    const delivery = deliveryOf(row);
    if (delivery === "recovered" && !row.lastSentSignature) continue; // gone before anyone was told — nothing to recover from
    rows.push({
      boardSlug: ref.boardSlug,
      boardTitle: boardTitle.get(ref.boardSlug) ?? ref.boardSlug,
      severity: row.severity,
      impactInr: row.impactInr ?? 0,
      title: row.title,
      action: row.action,
      ledgerKey: row.ledgerKey,
      signature: row.signature,
      entity: row.entity,
      source: row.source,
      delivery,
    });
  }

  // A board row the ledger says has recovered but the board still states is
  // simply open — the board is the truth for what is flagged today. Only a
  // ledger row with no board item behind it reports "recovered".
  const openTitles = new Set([...sales, ...product, ...inv, ...webItems].map((it) => `${it.boardSlug}|${it.itemId}`));
  for (const row of ledgerRows) {
    if (row.source !== "declarative-scan" || row.status !== "recovered" || !row.lastSentSignature) continue;
    for (const ref of row.itemRefs) {
      if (openTitles.has(`${ref.boardSlug}|${ref.itemId}`)) continue;
      if (filterVisibleItems([ref]).length === 0) continue;
      rows.push({
        boardSlug: ref.boardSlug,
        boardTitle: boardTitle.get(ref.boardSlug) ?? ref.boardSlug,
        severity: ref.severity,
        impactInr: ref.impactRupees,
        title: ref.title,
        action: null,
        itemId: ref.itemId,
        ledgerKey: row.ledgerKey,
        signature: row.signature,
        delivery: "recovered",
      });
    }
  }

  const allBoards = [
    { slug: NETWORK_PULSE.slug, title: NETWORK_PULSE.title, items: rows.filter((r) => r.boardSlug === NETWORK_PULSE.slug && r.delivery !== "recovered").length },
    { slug: PRODUCT_CATALOGUE.slug, title: PRODUCT_CATALOGUE.title, items: rows.filter((r) => r.boardSlug === PRODUCT_CATALOGUE.slug && r.delivery !== "recovered").length },
    { slug: INVENTORY_AGING.slug, title: INVENTORY_AGING.title, items: rows.filter((r) => r.boardSlug === INVENTORY_AGING.slug && r.delivery !== "recovered").length },
    { slug: WEB_FLOW.slug, title: WEB_FLOW.title, items: rows.filter((r) => r.boardSlug === WEB_FLOW.slug && r.delivery !== "recovered").length },
  ];
  // A board this brand cannot see is not named on the card at all.
  const boards = allBoards.filter((b) => isActionBoardVisible(b.slug));

  return { latest, boards, rows: mergeByEntity(rows) };
}
