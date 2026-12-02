# Feature: Auth

Session-based login protecting every page and every `/api/*` route except auth endpoints.

## Pages
- `/login` — login form. All other pages are wrapped in `ProtectedRoute`.

## Ownership paths
- Frontend: `artifacts/web/src/features/auth/` — Login page, AuthContext, ProtectedRoute.
- Backend: `artifacts/api-server/src/features/auth/` — auth routes + `requireAuth` middleware.
- Routes (paths unchanged): `/api/auth/login`, `/api/auth/logout`, `/api/auth/me`, and `/api/auth/sso` (below).

## Important behavior — do not change
- Sessions are express-session backed (SESSION_SECRET). Cookies are sent with `credentials: "include"` from the frontend.
- A sign-in must survive a restart (Fly stops, suspends and redeploys the API): session rows live
  in Postgres (`user_sessions`, `lib/session.ts`), never in process memory, and `SESSION_SECRET`
  is a Fly secret, never generated at boot. Re-setting it signs everyone out; boot logs its
  fingerprint (`sessions: Postgres store, signing secret fingerprint`) so a change is visible.
  `lib/session.db.test.ts` signs in, boots a fresh app and checks the cookie still works.
- A 401 from any `/api` call other than `/api/auth/*` and `/api/demo/*` signs the tab out
  (`features/auth/session-expiry.ts` watches `fetch`) and lands on `/login`, which, for a d2c
  user, links back to the control plane's "Open your board". Cards never show raw 401 text.
  That button reads "Continue as abhi…@gmail.com": the `munim.signInAgain` record keeps only
  the masked email (`maskEmail`), never the full address.
- One sign-out (d2c `docs/features/munim.md` "One sign-out"). A sign-out the person chose
  (`logout` in `AuthContext.tsx`) ends the board session, clears the sign-in-again record and,
  for a d2c user, navigates the browser to d2c's `GET /api/auth/signout?return=<board>/login`
  (d2c redirects only to a board origin in its `MUNIM_BOARDS`). Expiry never does this.
  The reverse: d2c's own sign-out sends the browser to `GET /api/auth/control-plane-signout`,
  which ends the board session and redirects only to the configured control plane's
  `/signin` (`CONTROL_PLANE_URL` / `MUNIM_D2C_URL`), else `/login`; never to a request URL.
- All feature routes are registered behind `requireAuth` in `routes/index.ts`; auth routes are public. Never register a new data route outside the protected block.

## Sign-in from d2c (`GET /api/auth/sso?token=…`)

"Open your board" in d2c signs the person in here. Contract: d2c's
`.agents/specs/munim-brand-contract.md` §3. Code: `features/auth/sso.ts` (checks, page,
handler) and `sso-store.ts` (nonce table, user upsert).

- Off unless `MUNIM_SSO_SECRET` is set: the route is a 404, so live Munim is unchanged.
- Token = `base64url(JSON payload) + "." + base64url(HMAC-SHA256(secret, payload_b64))`.
  Checked: signature (timing-safe), `v`/`iss`, `aud` = `MUNIM_PUBLIC_URL` (else the
  request's own origin), `brand_id` = `MUNIM_BRAND_ID` or the brand folder's own id (multi-brand: any brand
  the deployment holds, and the user is bound to it — `users.brand_id`; an email already
  bound to another brand is refused; see docs/features/multi-brand.md), `exp` ≤ `iat` + 120 s and not past (30 s skew on `iat`), then
  the nonce, once.
- Nonces are rows in `sso_nonce` (startup schema v37, plus a once-per-process ensure on
  first use), not process memory: the API autoscales to several machines, and an in-memory
  set would let a link work once per machine and again after a restart. Rows are deleted
  once their token has expired.
- The user is found by email (case-insensitive) or created with a random, unusable
  password; then the normal session is started (`regenerate`, `userId`, `save`) and the
  browser goes to `/`.
- Roles: both d2c roles become an ordinary Munim user. Munim's only elevated role is the
  operator admin group (`ADMIN_EMAILS`), which a brand's admin should not get. There is no
  read-only role, so a d2c viewer is not read-only here yet (follow-up).
- A failure is a plain HTML page (401, or 503 when `MUNIM_BRAND_ID` is missing) with a link
  to `MUNIM_D2C_URL`; the reason is logged, the token never. 30 attempts a minute per address.

## Verification
```sh
pnpm run check:auth
pnpm --filter @workspace/api-server run test -- src/features/auth
```

`sso.test.ts` needs no database: the shared d2c/Munim test vector, a valid sign-in, each
refusal (signature, tampering, expired, over 120 s, future, brand, audience, issuer, reused
nonce), 404 with the secret unset, 503 with no brand.
