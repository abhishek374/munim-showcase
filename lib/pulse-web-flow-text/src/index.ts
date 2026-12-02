/**
 * The Web Flow pulse cards' message text — "web-flow:live-watch" and
 * "web-flow:close" — shared between api-server (the WhatsApp send and the
 * PNG companion) and web (the Pulse Digest panel's React rendition).
 *
 * Both cards are WhatsApp-TEXT-first: the message string IS the deliverable
 * (see each card's own module doc in api-server's
 * src/features/pulse/cards/). Before this package existed, the digest panel
 * had no rendition for these renderers at all and fell through to a fallback
 * built for a different card shape, which is what "No data captured for
 * this card" actually meant (CardRenderers.tsx's REGISTRY had no entry for
 * either renderer). Importing the same `webLiveWatchText`/`websiteCloseText`
 * here that api-server uses to build the WhatsApp send is what makes the
 * digest and the send provably the same text — not duplicated logic with a
 * test hoping they stay in sync, but literally one function.
 */
export * from "./format.js";
export * from "./live-watch.js";
export * from "./close.js";
// The third text-first card, "actions:across-boards" (28-Sep-2026) — the same
// arrangement: model and message text here, canvas and ledger on the server.
export * from "./actions-across-boards.js";
