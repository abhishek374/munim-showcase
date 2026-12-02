/**
 * Constants shared with the app shell.
 *
 * Its own module, with no imports, so app.ts can read the webhook path without
 * pulling the feature barrel — and through it the whole Ask pipeline — into
 * the middleware-setup phase of boot. The value is declared once here rather
 * than written out in both app.ts and routes/index.ts, where the two copies
 * could drift and silently stop the raw body being captured for the very
 * requests whose signature depends on it.
 */
export const WEBHOOK_RAW_BODY_PATH = "/api/whatsapp-cloud/webhook";
