// app/uninstalled, subscribed through the Admin API on each store our app is installed on
// (the privacy compliance topics are set on the app itself, not here: docs/features/privacy.md).
// shopify.dev webhookSubscriptionCreate (read 2-Oct-2026): `uri` replaces the deprecated
// `callbackUrl`. Subscribing twice to the same address is refused with a userError; that
// counts as subscribed.
const API_VERSION = "2026-07"; // same as services/data/connectors/shopify/client.py

const MUTATION = `mutation sub($topic: WebhookSubscriptionTopic!, $sub: WebhookSubscriptionInput!) {
  webhookSubscriptionCreate(topic: $topic, webhookSubscription: $sub) {
    webhookSubscription { id }
    userErrors { field message }
  }
}`;

/** Where Shopify sends this app's webhooks: <APP_ORIGIN>/api/shopify/webhooks. */
export function webhookUri(publicOrigin: string): string {
  return `${publicOrigin.replace(/\/+$/, "")}/api/shopify/webhooks`;
}

export async function subscribeAppUninstalled(shop: string, accessToken: string, uri: string): Promise<void> {
  const res = await fetch(`https://${shop}/admin/api/${API_VERSION}/graphql.json`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", "x-shopify-access-token": accessToken },
    body: JSON.stringify({ query: MUTATION, variables: { topic: "APP_UNINSTALLED", sub: { uri } } }),
    signal: AbortSignal.timeout(15_000),
  });
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Shopify answered HTTP ${res.status}`);
  if (body.errors?.length) throw new Error(String(body.errors[0]?.message ?? "GraphQL error").slice(0, 200));
  const errs: { message?: string }[] = body.data?.webhookSubscriptionCreate?.userErrors ?? [];
  const real = errs.filter((e) => !/already been taken|already exists/i.test(e.message ?? ""));
  if (real.length) throw new Error(String(real[0]!.message).slice(0, 200));
}
