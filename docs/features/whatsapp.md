# Feature: WhatsApp

Baileys-based WhatsApp connection, QR/pairing linking, messaging, disconnect alerts, and the channel/subscription management surfaces.

## Pages
- `/whatsapp-setup` — delivery home: connection status pill (opens diagnostics drawer), quick links to Channels/Subscriptions, alert verification, global delivery log.
- `/channels` — registered channel list (name, function tag, owner, member count, active subscriptions, last delivered) with register / edit / deregister (warns when active subscriptions exist).
- `/subscriptions` — pulse × channel matrix, toggleable by-pulse / by-channel, filterable by function tag; deactivate (preserves row) or delete per cell.
- WhatsApp controls also appear on `/pulse-preview` (shared feature components).

## Channel registration
- Raw WhatsApp groups are exposed **only** via the search-first picker (`RegisterChannelForm`, backed by `GET /api/channels/available-groups?q=`). Everywhere else, registered channels are the only delivery targets.
- Connection diagnostics collapsed into `ConnectionStatusPill` (header pill + drawer with QR, pairing, reset, test message). `ConnectionDiagnosticsPanel` remains for legacy embedding but is no longer the primary surface.

## Ownership paths
- Frontend: `artifacts/web/src/features/whatsapp/` (pages: WhatsAppSetup, Channels, Subscriptions).
- Backend: `artifacts/api-server/src/features/whatsapp/` (Baileys lifecycle split into focused modules behind `index.ts`); channel routes live in the pulse feature (`features/pulse/routes/channels.ts`) mounted at `/api/channels`.
- Routes (paths unchanged): `/api/whatsapp/*` — status, start-qr, request-pairing-code, reset, groups, send-report, test-message, test-alert. New: `/api/channels/*`.
- `send-report` only delivers to registered active channels: pass `channelId`, or a `to` JID/phone that matches a registered active channel's JID. Raw unregistered targets are rejected with 400.

## Important behavior — do not change
- **QR flow is single-shot and manually initiated.** No automatic QR regeneration; the user clicks to start a session.
- **Pairing code is requested only after the socket is open** (`waitForSocketOpen`). A 401 during the pairing window means *retry*, not logout. WhatsApp rate-limits pairing attempts.
- Reconnect/backoff timings and credential-file handling must not be altered casually.
- Frontend polls `/api/whatsapp/status` every 3s while mounted (1s while linking).
- Group sends require cached group metadata (`hasCachedGroupMetadata`) — never force a metadata fetch inside the send path.

## Verification
```sh
pnpm run check:whatsapp     # typecheck both packages + whatsapp tests
pnpm --filter @workspace/api-server exec vitest run src/features/whatsapp
```
