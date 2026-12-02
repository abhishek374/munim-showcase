// "Open your board": the signed link to a store's Munim board. The token must verify with the
// shared secret and carry the session's organisation, store (as brand) and role; a store with
// no board gets no button and no link; the store comes only from the session.
import { createHmac } from "node:crypto";
import { eq, tenants, users } from "@workspace/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { get, kit, PASSWORD, post, recordingMailer, register, SECRET, sidOf, tokenIn, type Kit } from "../../test-kit.js";
import { signSession, signUserSession } from "../auth/index.js";
import { boardReturnUrl, parseMunimBoards } from "./routes.js";
import { signMunimSsoToken, type MunimSsoPayload } from "./token.js";

// Shared test vector: the SAME payload, secret and token are in Munim's
// artifacts/api-server/src/features/auth/sso.test.ts. If either side changes how a token is
// built or read, one of the two tests fails.
const VECTOR_SECRET = "shared-vector-secret";
const VECTOR_PAYLOAD: MunimSsoPayload = {
  v: 1,
  iss: "munim-d2c",
  aud: "https://munim-pilot.example",
  sub: "u_vector",
  email: "owner@example.com",
  name: "Owner",
  org_id: "o_vector",
  brand_id: "t_pilot",
  role: "viewer",
  store_scope: null,
  iat: 1790000000,
  exp: 1790000060,
  nonce: "n_vector_0001",
};
const VECTOR_TOKEN =
  "eyJ2IjoxLCJpc3MiOiJtdW5pbS1kMmMiLCJhdWQiOiJodHRwczovL211bmltLWdvb2RndWRpLmV4YW1wbGUiLCJzdWIiOiJ1X3ZlY3RvciIsImVtYWlsIjoib3duZXJAZXhhbXBsZS5jb20iLCJuYW1lIjoiT3duZXIiLCJvcmdfaWQiOiJvX3ZlY3RvciIsImJyYW5kX2lkIjoidF9nb29kZ3VkaSIsInJvbGUiOiJ2aWV3ZXIiLCJzdG9yZV9zY29wZSI6bnVsbCwiaWF0IjoxNzkwMDAwMDAwLCJleHAiOjE3OTAwMDAwNjAsIm5vbmNlIjoibl92ZWN0b3JfMDAwMSJ9.J3Ay_dqQYfuIrUigwM4ZGnmoHJeRRuFdthLRLRhCy_g";

const SSO_SECRET = "munim-sso-test-secret";
const BOARD = "https://board-a.test";

/** Verifies the token the way Munim does (signature first), and returns its payload. */
function open(token: string, secret: string): MunimSsoPayload {
  const [body, mac] = token.split(".");
  expect(createHmac("sha256", secret).update(body!).digest("base64url")).toBe(mac);
  return JSON.parse(Buffer.from(body!, "base64url").toString("utf8"));
}

const tokenOf = (url: string) => new URL(url).searchParams.get("token")!;
const cookie = (value: string) => `sid=${encodeURIComponent(value)}`;

let k: Kit;
beforeAll(async () => {
  k = await kit();
});
afterAll(() => k.close());

async function verified(email: string) {
  await k.handle.db.update(users).set({ emailVerifiedAt: new Date() }).where(eq(users.email, email));
}

describe("shared test vector", () => {
  it("signs the fixed payload to exactly the token Munim's test verifies", () => {
    expect(signMunimSsoToken(VECTOR_PAYLOAD, VECTOR_SECRET)).toBe(VECTOR_TOKEN);
    expect(open(VECTOR_TOKEN, VECTOR_SECRET)).toEqual(VECTOR_PAYLOAD);
  });
});

describe("Open your board", () => {
  it("signs the session's store, organisation and role, and only for a store with a board", async () => {
    const mailer = recordingMailer();
    const base = k.start({ mailer, munim: { boards: { "t_brand-a": BOARD }, secret: SSO_SECRET } });
    const a = await register(base, "Brand Co", "owner@brand.in");
    const orgId = a.me.organisation.id;
    const userId = a.me.user.id;
    await k.handle.db.insert(tenants).values([
      { id: "t_brand-a", name: "Brand A", organisationId: orgId, shopDomain: "brand-a.myshopify.com" },
      { id: "t_brand-b", name: "Brand B", organisationId: orgId, shopDomain: "brand-b.myshopify.com" },
    ]);
    const onA = cookie(signUserSession({ userId, orgId, tenantId: "t_brand-a" }, SECRET));
    const onB = cookie(signUserSession({ userId, orgId, tenantId: "t_brand-b" }, SECRET));

    // Unproven email: the button shows, but no link is made (Munim signs in by email).
    expect(await (await get(`${base}/api/munim/board`, onA)).json()).toEqual({ available: true });
    const unverified = await post(`${base}/api/munim/sso`, {}, onA);
    expect(unverified.status).toBe(403);
    expect((await unverified.json()).code).toBe("email_unverified");
    await verified("owner@brand.in");

    const res = await post(`${base}/api/munim/sso`, {}, onA);
    expect(res.status).toBe(200);
    const { url } = await res.json();
    expect(url.startsWith(`${BOARD}/api/auth/sso?token=`)).toBe(true);
    const p = open(tokenOf(url), SSO_SECRET);
    expect(p).toMatchObject({
      v: 1,
      iss: "munim-d2c",
      aud: BOARD,
      sub: userId,
      email: "owner@brand.in",
      org_id: orgId,
      brand_id: "t_brand-a",
      role: "admin",
      store_scope: null,
    });
    expect(p.exp - p.iat).toBeGreaterThan(0);
    expect(p.exp - p.iat).toBeLessThanOrEqual(120);
    expect(Math.abs(p.iat - Date.now() / 1000)).toBeLessThan(5);
    // A wrong secret does not verify.
    expect(() => open(tokenOf(url), "another-secret")).toThrow();
    // Every link has its own nonce.
    const again = open(tokenOf((await (await post(`${base}/api/munim/sso`, {}, onA)).json()).url), SSO_SECRET);
    expect(again.nonce).not.toBe(p.nonce);

    // The store comes from the session only: naming another store in the request changes nothing.
    const named = await (await post(`${base}/api/munim/sso?tenantId=t_brand-b`, { tenantId: "t_brand-b", brand_id: "t_brand-b" }, onA)).json();
    expect(open(tokenOf(named.url), SSO_SECRET).brand_id).toBe("t_brand-a");

    // A store with no board: no button, no link.
    expect(await (await get(`${base}/api/munim/board`, onB)).json()).toEqual({ available: false });
    const none = await post(`${base}/api/munim/sso`, {}, onB);
    expect(none.status).toBe(404);
    expect((await none.json()).code).toBe("no_board");

    // A person in another organisation, with a validly signed cookie naming this store, gets nothing.
    const other = await register(base, "Other Co", "other@else.in");
    await verified("other@else.in");
    const forged = cookie(signUserSession({ userId: other.me.user.id, orgId: other.me.organisation.id, tenantId: "t_brand-a" }, SECRET));
    expect(await (await get(`${base}/api/munim/board`, forged)).json()).toEqual({ available: false });
    expect((await post(`${base}/api/munim/sso`, {}, forged)).status).toBe(404);

    // A viewer gets role viewer.
    await post(`${base}/api/org/invites`, { email: "viewer@brand.in", role: "viewer", storeScope: "selected", storeIds: ["t_brand-a"] }, a.sid);
    const accepted = await post(`${base}/api/invites/${tokenIn(mailer.sent.at(-1)!.text, "invite")}/accept`, { password: PASSWORD });
    const vMe = await (await get(`${base}/api/me`, sidOf(accepted)!)).json();
    const vSid = cookie(signUserSession({ userId: vMe.user.id, orgId, tenantId: "t_brand-a" }, SECRET));
    const v = await (await post(`${base}/api/munim/sso`, {}, vSid)).json();
    expect(open(tokenOf(v.url), SSO_SECRET)).toMatchObject({ role: "viewer", brand_id: "t_brand-a", email: "viewer@brand.in", org_id: orgId });

    // A store-only session (setup link) is not a person: no board.
    expect((await get(`${base}/api/munim/board`, cookie(signSession("t_brand-a", SECRET)))).status).toBe(401);
    expect((await post(`${base}/api/munim/sso`, {}, cookie(signSession("t_brand-a", SECRET)))).status).toBe(401);
    expect((await post(`${base}/api/munim/sso`, {})).status).toBe(401);
  });

  it("offers no board when MUNIM_SSO_SECRET is unset", async () => {
    const base = k.start({ munim: { boards: { "t_nosecret": BOARD } } });
    const a = await register(base, "No Secret", "owner@nosecret.in");
    await verified("owner@nosecret.in");
    const orgId = a.me.organisation.id;
    await k.handle.db.insert(tenants).values({ id: "t_nosecret", name: "NS", organisationId: orgId, shopDomain: "ns.myshopify.com" });
    const c = cookie(signUserSession({ userId: a.me.user.id, orgId, tenantId: "t_nosecret" }, SECRET));
    expect(await (await get(`${base}/api/munim/board`, c)).json()).toEqual({ available: false });
    expect((await post(`${base}/api/munim/sso`, {}, c)).status).toBe(404);
  });
});

describe("MUNIM_BOARDS", () => {
  it("parses a tenant -> URL map and refuses anything else", () => {
    expect(parseMunimBoards(undefined)).toEqual({});
    expect(parseMunimBoards("")).toEqual({});
    expect(parseMunimBoards('{"t_pilot":"https://gg.fly.dev/"}')).toEqual({ t_pilot: "https://gg.fly.dev" });
    expect(() => parseMunimBoards("{not json")).toThrow(/not valid JSON/);
    expect(() => parseMunimBoards('["https://x"]')).toThrow(/JSON object/);
    expect(() => parseMunimBoards('{"t_x":"ftp://x"}')).toThrow(/http/);
  });
});

// One sign-out: the board's deliberate sign-out navigates the browser to GET /api/auth/signout,
// which ends the d2c session and sends the browser back to the board's sign-in page, and
// nowhere else (no open redirect).
describe("GET /auth/signout (from the board)", () => {
  const BOARDS = { "t_brand-a": BOARD, t_other: "https://board-b.test/munim" };

  it("clears the session and redirects to a board's own sign-in page", async () => {
    const base = k.start({ munim: { boards: BOARDS, secret: SSO_SECRET } });
    const a = await register(base, "Signout Co", "owner@signout.in");
    const back = `${BOARD}/login`;
    const res = await get(`${base}/api/auth/signout?return=${encodeURIComponent(back)}`, a.sid);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(back);
    const cleared = res.headers.getSetCookie().find((c) => c.startsWith("sid="));
    expect(cleared).toMatch(/^sid=;/);
    expect(cleared).toMatch(/Expires=Thu, 01 Jan 1970/);
    // The other board's origin is allowed too (its path does not matter, the origin does).
    const b = await get(`${base}/api/auth/signout?return=${encodeURIComponent("https://board-b.test/login")}`);
    expect(b.headers.get("location")).toBe("https://board-b.test/login");
  });

  it("refuses a foreign return URL: the session still ends, the browser lands on /signin", async () => {
    const base = k.start({ munim: { boards: BOARDS, secret: SSO_SECRET } });
    for (const evil of [
      "https://evil.test/login",
      "https://board-a.test.evil.test/login",
      "//evil.test/login",
      "/signin",
      "javascript:alert(1)",
      "https://user:pw@board-a.test/login",
      "http://board-a.test/login", // other scheme = other origin
    ]) {
      const res = await get(`${base}/api/auth/signout?return=${encodeURIComponent(evil)}`);
      expect(res.status, evil).toBe(302);
      expect(res.headers.get("location"), evil).toBe("/signin");
      expect(res.headers.getSetCookie().some((c) => c.startsWith("sid=;")), evil).toBe(true);
    }
    expect((await get(`${base}/api/auth/signout`)).headers.get("location")).toBe("/signin");
  });

  it("d2c's own sign-out (no return) also ends the store's board session; others land on /signin", async () => {
    const base = k.start({ munim: { boards: BOARDS, secret: SSO_SECRET } });
    const a = await register(base, "Chain Co", "owner@chain.in");
    const orgId = a.me.organisation.id;
    await k.handle.db.insert(tenants).values({ id: "t_other", name: "Other", organisationId: orgId, shopDomain: "chain.myshopify.com" });
    const onBoard = cookie(signUserSession({ userId: a.me.user.id, orgId, tenantId: "t_other" }, SECRET));
    const res = await get(`${base}/api/auth/signout`, onBoard);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://board-b.test/munim/api/auth/control-plane-signout");
    expect(res.headers.getSetCookie().some((c) => c.startsWith("sid=;"))).toBe(true);
    // Coming from the board (a return): straight back, never bounced to the board again.
    const fromBoard = await get(`${base}/api/auth/signout?return=${encodeURIComponent("https://board-b.test/login")}`, onBoard);
    expect(fromBoard.headers.get("location")).toBe("https://board-b.test/login");
    // No board for the session's store, or no session: /signin.
    expect((await get(`${base}/api/auth/signout`, a.sid)).headers.get("location")).toBe("/signin");
    // Secret unset: no board is offered, so none is chained to.
    const noSecret = k.start({ munim: { boards: BOARDS } });
    expect((await get(`${noSecret}/api/auth/signout`, onBoard)).headers.get("location")).toBe("/signin");
  });

  it("allows nothing when no board is configured", () => {
    expect(boardReturnUrl({}, `${BOARD}/login`)).toBeNull();
    expect(boardReturnUrl(BOARDS, ["x"])).toBeNull();
    expect(boardReturnUrl(BOARDS, `${BOARD}/login?x=1`)).toBe(`${BOARD}/login?x=1`);
  });
});
