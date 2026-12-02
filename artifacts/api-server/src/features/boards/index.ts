/**
 * Boards feature module — boards and cards.
 *
 * Ownership:
 *   - Board CRUD: features/boards/routes/boards.ts
 *   - Card templates: features/boards/routes/cards.ts
 *
 * A metric change/creation request is NOT here — that lives on the metric
 * dictionary's own log (features/ask/routes/semantic-layer.ts's
 * /dictionary/:id/requests), reusing metric_dictionary_changelog. An earlier,
 * unconnected in-memory /api/metric-requests stub used to live in this
 * module (9-Aug) — dead on arrival, no caller ever wired to it — and was
 * removed 9-Sep in favor of the real, persisted version.
 *
 * All routes are registered in routes/index.ts under requireAuth.
 */
export { default as boardsRouter } from "./routes/boards.js";
export { default as cardsRouter } from "./routes/cards.js";
export { default as capabilitiesRouter } from "./routes/capabilities.js";
export {
  capabilityView,
  hiddenBoardSlugs,
  hiddenTileKeys,
  isBoardVisible,
  isEndpointFedByBrand,
  isKnownTileVisible,
} from "./board-capabilities.js";
export { CARD_TEMPLATES, type CardSpec, type Board } from "./card-templates.js";
export {
  seedBuiltinBoards,
  listBoards,
  getBoardDetail,
  BOARD_SECTIONS,
  BOARD_SOURCES,
  type BoardSection,
  type BoardSource,
  type BoardSummary,
} from "./board-store.js";
