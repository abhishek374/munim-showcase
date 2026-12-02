# Feature: munim ("Open your board")

A signed-in person presses **Open your board** on `/app` and lands in their store's Munim
board, already signed in. Plan step P1.5 (sign-in part). The binding token format and routes
are `.agents/specs/munim-brand-contract.md` §3; Munim's side is `GET /api/auth/sso` in the
Munim repo (`artifacts/api-server/src/features/auth/sso.ts`).

## How it works

1. `/app` asks `GET /api/munim/board` → `{available}`. True only for a person (not a
   store-only session) whose session store is listed in `MUNIM_BOARDS`, with
   `MUNIM_SSO_SECRET` set. Otherwise the page shows "Your Munim board is being set up" and
   no button.
2. The button calls `POST /api/munim/sso` → `{url}` = `<board URL>/api/auth/sso?token=…`,
   and the browser goes there. Munim checks the token, signs the person in by email and
   redirects to `/`.
3. Token: `base64url(JSON payload) + "." + base64url(HMAC-SHA256(MUNIM_SSO_SECRET, payload_b64))`.
   Payload: `v 1`, `iss "munim-d2c"`, `aud` = the board URL, `sub` = d2c user id, `email`,
   `name`, `org_id`, `brand_id` = the session's tenant id, `role` `admin|viewer` (the
   membership's role), `store_scope null`, `iat`, `exp = iat + 60`, a random `nonce`
   (Munim accepts each nonce once).

`store_scope` is always null: one Munim brand is one d2c store, and a viewer limited to
chosen stores can only have this store in the session if it is among them
(`membershipMiddleware`), so they see the whole brand.

Someone who has just accepted an invitation lands on `/app?open=board`: the card opens the
board once even if this browser session has opened it before, then removes the param with
`history.replaceState` so a refresh or Back shows the card (`accounts.md`).

Opening the app from Shopify admin uses the same link (`munimBoardLink`, exported from
the feature): the API redirects straight to it after signing the person in
(`accounts.md` "Open from Shopify admin").

## One sign-out

Signing out of the board signs the person out of d2c in the same browser, so the board's
"sign in again" button cannot sign them straight back in. The board (another site) cannot
clear d2c's cookie with a fetch, so its deliberate sign-out ends its own session and then
navigates the browser to `GET /api/auth/signout?return=<board>/login`. d2c clears `sid` and
redirects to `return` only when its origin is the origin of a board in `MUNIM_BOARDS`
(`boardReturnUrl`); anything else (another origin, a relative or protocol-relative URL,
userinfo) is refused and the browser lands on `/signin`. The route is public: it only ends
this browser's session. A board session that merely expired never comes here.

The reverse: the Shell's "Sign out" navigates to the same route with no `return`. When the
session's store has a board (`MUNIM_BOARDS` + `MUNIM_SSO_SECRET`), the browser goes on to
`<board>/api/auth/control-plane-signout`, which ends the board session and redirects to this
site's `/signin` (the board's `CONTROL_PLANE_URL`); otherwise straight to `/signin`.

## Errors

| Case | Answer |
|---|---|
| No session, or a store-only session | 401 `unauthenticated` |
| Store has no board, secret unset, or the session's store was dropped (other organisation, outside a viewer's stores) | 404 `no_board` |
| Email not confirmed (Munim signs in by email, so an unproven address could open someone else's Munim account) | 403 `email_unverified` |

## Config

- `MUNIM_BOARDS`: JSON `{"<tenant id>": "https://<board>"}`. Invalid JSON or a non-http URL
  stops the API at start. A trailing slash is dropped.
- `MUNIM_SSO_SECRET`: the same value as `MUNIM_SSO_SECRET` on every Munim board. Never logged.
- Fly: both on the API app (`fly secrets set`; see the comments in `fly.api-*.toml`).

## Ownership paths

- `apps/api/src/features/munim/` (routes, token, test)
- `apps/web/src/features/onboarding/pages/BoardPage.tsx` (`OpenBoard`)
- `lib/api-spec/openapi.yaml`: `/munim/board`, `/munim/sso`, `GET /auth/signout`, `MunimBoard`, `MunimSsoLink`

## Must not change

- The tenant (brand) comes only from the session, never the request.
- The token format and payload are the contract's (§3). Change them only with Munim's side
  and the shared test vector, which is in both repos' tests.
- The secret and tokens are never logged.

## Verification

- `pnpm run check:munim` (`munim.test.ts`): the shared vector signs to the exact token
  Munim's test verifies; the token verifies with the secret and not another; the payload has
  the session's organisation, store and role (admin, viewer); a request naming another store
  changes nothing; no board / no secret / another organisation → 404 and `available: false`;
  unverified email → 403; store-only session → 401; `MUNIM_BOARDS` parsing.

## Follow-ups

- Deployment: set the two env vars on the API and `MUNIM_SSO_SECRET` + the brand on the
  Munim board (not in scope of P1.5 sign-in).
- Munim has no read-only role yet, so a d2c viewer becomes an ordinary Munim user (see
  Munim's `docs/features/auth.md`).
