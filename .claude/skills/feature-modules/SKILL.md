---
name: feature-modules
description: Feature-module structure and change workflow for the Munim/PilotStore codebase. Load BEFORE making any change to artifacts/web (frontend) or artifacts/api-server (API) — it tells you which feature owns the code, what behavior must not change, and which targeted checks to run.
---

# Feature Modules — Munim / PilotStore

The frontend (`artifacts/web`) and API server (`artifacts/api-server`) are organized by **feature**, not by layer. Every product area has one owning feature folder in each package, one feature-map doc, and one targeted check script.

Features: `whatsapp`, `pulse`, `ask`, `boards`, `analytics`, `auth`.

## Workflow — follow in order

1. **Read the feature map first.** Before touching code, read `docs/features/<feature>.md` for the area you're changing. It lists the pages, ownership paths, behavior that must not change, and verification commands. If your change spans two features, read both maps.
2. **Touch only the owning feature folder.**
   - Frontend code lives in `artifacts/web/src/features/<feature>/` (components/, hooks/, pages/).
   - API code lives in `artifacts/api-server/src/features/<feature>/`.
   - Shared UI primitives stay in `artifacts/web/src/components/ui/`. Cross-feature imports go through the feature's `index.ts` public surface only — never deep-import another feature's internals.
3. **Keep files focused.** Pages and components stay under ~300 lines. If an edit would push a file well past that, split a component out inside the same feature first.
4. **Run proportional validation** before finishing. Start with the smallest check that
   proves the changed behavior; do not automatically run every test in the feature folder:
   - frontend-only UI: frontend typecheck plus one focused browser interaction or screenshot
   - one backend module/route: package typecheck plus the relevant test file or named test
   - persistence, auth, idempotency, or service boundary: focused integration/contract test
     plus one real request through the production path
   - shared renderer/adapter/route contract or parity refactor: the full affected feature suite

   Feature scripts remain available when the change is broad:
   ```sh
   pnpm run check:<feature>    # e.g. pnpm run check:whatsapp
   ```
   For genuinely cross-cutting or release-level changes, run the full gate:
   ```sh
   pnpm run typecheck && pnpm run build && pnpm run test
   ```
   The task plan must name the chosen validation level and exact commands.
5. **Restart the affected workflow** (`artifacts/api-server: API Server` and/or `artifacts/web: web`) and verify the page in the preview.

### Phase and ownership boundary

For work that follows another task or spans multiple feature modules, write down:

- **Already provided** — upstream behavior and interfaces to consume as-is.
- **Owned here** — the smallest behavior this change adds or fixes.
- **Deferred/downstream** — adjacent behavior owned by a later task or separate feature.

Check the merged upstream diff before editing. If the upstream task already changed a shared renderer, adapter, route, or test boundary, do not rebuild it from the older plan; add only the missing behavior owned by the current task. Keep compatibility checks at the boundary, but do not duplicate upstream or downstream test suites.

## Hard rules

- **Never change API route URL paths** or route registration order. Notably: `/delivery-log` before `/:id/delivery-log` (subscriptions), `/stores/compare` before `/:storeId` (stores).
- **All data routes are auth-protected.** New API routes go inside the `requireAuth` block in `artifacts/api-server/src/routes/index.ts`.
- **WhatsApp QR flow is single-shot and manual.** Pairing code only after socket open; 401 during pairing = retry, not logout. Never add automatic QR regeneration or change reconnect timings.
- The API package is ESM — relative imports need `.js` extensions.
- Frontend API calls use the `BASE = import.meta.env.BASE_URL` prefix — never root-relative `/api/...`.
- Old top-level paths (`src/pages/*`, `src/lib/whatsapp.ts`, etc.) may exist as thin re-export shims. Do not add new code to shims; add it in the feature folder.

## Adding a new feature

1. Create `artifacts/web/src/features/<name>/` and/or `artifacts/api-server/src/features/<name>/` with an `index.ts` public surface.
2. Write `docs/features/<name>.md` (pages, ownership paths, behavior notes, verification).
3. Add a `check:<name>` script to the root `package.json` mirroring the existing ones.
4. Add focused tests under the API feature folder (`*.test.ts`, run by vitest).
