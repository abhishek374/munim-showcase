// Which of the scopes our Shopify app asks for a connected store has not granted. The
// connection row is the source of truth: `connections.scopes` is what the store's token can
// do, read from Shopify (currentAppInstallation.accessScopes) every time a token is stored.
//
// Required against optional (seen on prod, 6-Oct): the app uses Shopify-managed install, so
// the authorization-code grant gives only the app version's REQUIRED scopes. A required scope
// added in a new version is granted by the store's own grant again, which opening the app now
// sends a store through when it lacks one. An OPTIONAL scope (SHOPIFY_OPTIONAL_SCOPES, e.g.
// read_legal_policies) is never granted that way: Shopify grants it only through its
// optional-scopes request (App Bridge `scopes.request`, embedded apps), and our app is not
// embedded. So optional scopes are never re-asked and are shown as "not available to request
// from this app" (docs/features/connections.md "Open from Shopify admin").

/** A merchant whose grant still lacks a required scope is asked again at most this often on open. */
export const SCOPE_REASK_MS = 7 * 24 * 3600 * 1000;

/** "read_orders, read_products" → ["read_orders", "read_products"] */
export function scopeList(scopes: string | null | undefined): string[] {
  return (scopes ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** The app's scopes as config lists them: SHOPIFY_SCOPES and, of those, SHOPIFY_OPTIONAL_SCOPES. */
export interface AppScopes {
  scopes: string;
  optionalScopes?: string;
}

/** The app version's required scopes: every app scope not listed as optional. */
export function requiredScopes(app: AppScopes): string[] {
  const optional = new Set(scopeList(app.optionalScopes));
  return scopeList(app.scopes).filter((s) => !optional.has(s));
}

/** The `wanted` scopes the store has not granted. `write_x` covers `read_x` (Shopify implies it). */
export function ungrantedScopes(granted: readonly string[], wanted: readonly string[]): string[] {
  const have = new Set(granted);
  return wanted.filter((s) => !have.has(s) && !(s.startsWith("read_") && have.has(`write_${s.slice(5)}`)));
}

/** Of a connected store's ungranted app scopes: `required` ones its own grant gives (opening the
 *  app or "Update permissions" asks), `optional` ones this app cannot request. */
export function scopeGaps(granted: readonly string[], app: AppScopes): { required: string[]; optional: string[] } {
  return { required: ungrantedScopes(granted, requiredScopes(app)), optional: ungrantedScopes(granted, scopeList(app.optionalScopes)) };
}

/**
 * Opening the app should send the store through its own grant again: it lacks a REQUIRED app
 * scope, and an earlier grant did not come back without one in the last week (no loop).
 */
export function shouldReaskScopes(c: { scopes: readonly string[]; scopesDeclinedAt: Date | null }, app: AppScopes, now = Date.now()): boolean {
  if (ungrantedScopes(c.scopes, requiredScopes(app)).length === 0) return false;
  return !c.scopesDeclinedAt || now - c.scopesDeclinedAt.getTime() >= SCOPE_REASK_MS;
}
