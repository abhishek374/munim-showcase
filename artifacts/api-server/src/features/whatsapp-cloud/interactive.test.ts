/**
 * Clickable follow-ups (interactive.ts): the payload builders and Meta's
 * limits, the reply-id codec, the 24-hour window, choice detection, inbound
 * parsing of list_reply / button_reply, and the Graph send — including the
 * WHATSAPP_TEST_ALLOWLIST gate. Pure; fake fetch; no network.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BUTTON_TITLE_MAX,
  LIST_MAX_ROWS,
  LIST_ROW_DESC_MAX,
  LIST_ROW_ID_MAX,
  LIST_ROW_TITLE_MAX,
  buildFollowUpList,
  buildReplyButtons,
  clip,
  detectChoices,
  resolveInteractiveReply,
  withinServiceWindow,
} from "./interactive.js";
import { parseWebhookPayload } from "./inbound-parse.js";
import { createCloudSender } from "./cloud-client.js";
import type { CloudApiConfig } from "./config.js";

const Q1 = "What were the top categories by net sales over the last 7 days?";
const Q2 = "How many new vs repeat customers did we have this month?";

describe("buildFollowUpList", () => {
  it("builds Meta's list shape: short title, full question in description and id", () => {
    const list = buildFollowUpList([Q1, Q2])!;
    expect(list).toEqual({
      type: "list",
      body: { text: "Reply with your own question, or tap a suggested one below." },
      action: {
        button: "Suggestions",
        sections: [
          {
            title: "Suggested questions",
            rows: [
              { id: `q:${Q1}`, title: "What were the top…", description: Q1 },
              { id: `q:${Q2}`, title: "How many new vs repeat…", description: Q2 },
            ],
          },
        ],
      },
    });
  });

  it("keeps every field inside Meta's limits", () => {
    const long = `${"Which of our gifting categories grew fastest ".repeat(8)}?`;
    const many = Array.from({ length: 14 }, (_, i) => `Question number ${i + 1} about net sales?`);
    const list = buildFollowUpList([long, ...many])!;
    const rows = list.action.sections[0]!.rows;
    expect(rows).toHaveLength(LIST_MAX_ROWS);
    for (const r of rows) {
      expect(r.title.length).toBeLessThanOrEqual(LIST_ROW_TITLE_MAX);
      expect(r.description!.length).toBeLessThanOrEqual(LIST_ROW_DESC_MAX);
      expect(r.id.length).toBeLessThanOrEqual(LIST_ROW_ID_MAX);
    }
    expect(list.action.button.length).toBeLessThanOrEqual(20);
    expect(list.action.sections[0]!.title.length).toBeLessThanOrEqual(24);
  });

  it("drops blanks and duplicates, and returns null for nothing", () => {
    expect(buildFollowUpList(["", "  "])).toBeNull();
    expect(buildFollowUpList([Q1, Q1])!.action.sections[0]!.rows).toHaveLength(1);
  });
});

describe("buildReplyButtons", () => {
  it("builds 2-3 reply buttons with the choice in the id", () => {
    expect(buildReplyButtons("Should I use calendar weeks instead?", ["Yes", "No"])).toEqual({
      type: "button",
      body: { text: "Should I use calendar weeks instead?" },
      action: {
        buttons: [
          { type: "reply", reply: { id: "a:Yes", title: "Yes" } },
          { type: "reply", reply: { id: "a:No", title: "No" } },
        ],
      },
    });
  });

  it("refuses fewer than 2 or more than 3 choices, and clips titles to 20", () => {
    expect(buildReplyButtons("?", ["Yes"])).toBeNull();
    expect(buildReplyButtons("?", ["a", "b", "c", "d"])).toBeNull();
    const b = buildReplyButtons("Which one?", ["Net sales including shipping", "Gross sales"])!;
    for (const x of b.action.buttons) expect(x.reply.title.length).toBeLessThanOrEqual(BUTTON_TITLE_MAX);
    expect(b.action.buttons[0]!.reply.id).toBe("a:Net sales including shipping");
  });
});

describe("resolveInteractiveReply", () => {
  it("returns the carried question or answer, else the title", () => {
    expect(resolveInteractiveReply(`q:${Q1}`, "What were the top…")).toBe(Q1);
    expect(resolveInteractiveReply("a:Yes", "Yes")).toBe("Yes");
    expect(resolveInteractiveReply("legacy-id", "Top products")).toBe("Top products");
    expect(resolveInteractiveReply(undefined, undefined)).toBeNull();
  });
});

describe("withinServiceWindow", () => {
  const now = new Date("2026-10-04T12:00:00Z");
  const secs = (d: Date) => String(Math.floor(d.getTime() / 1000));
  it("is inside for a message seconds or hours old, outside after 24h or with no timestamp", () => {
    expect(withinServiceWindow(secs(new Date("2026-10-04T11:59:50Z")), now)).toBe(true);
    expect(withinServiceWindow(secs(new Date("2026-10-03T12:30:00Z")), now)).toBe(true);
    expect(withinServiceWindow(secs(new Date("2026-10-03T11:59:00Z")), now)).toBe(false);
    expect(withinServiceWindow("", now)).toBe(false);
    expect(withinServiceWindow("garbage", now)).toBe(false);
  });
});

describe("detectChoices", () => {
  it("reads 2-3 short options from a closing 'did you mean' question", () => {
    expect(detectChoices("Net sales were ₹4.15L. Did you mean net sales or gross sales?")).toEqual({
      question: "Did you mean net sales or gross sales?",
      choices: ["Net sales", "Gross sales"],
    });
    expect(detectChoices("Would you like to see units, orders or net sales?")!.choices).toEqual(["Units", "Orders", "Net sales"]);
  });

  it("falls back to Yes / No for a yes-no confirmation", () => {
    expect(detectChoices("I read 'last week' as the last 7 days to 1 Oct. Should I use calendar weeks instead?")).toEqual({
      question: "Should I use calendar weeks instead?",
      choices: ["Yes", "No"],
    });
  });

  it("ignores answers that do not end by asking the owner to choose", () => {
    expect(detectChoices("Net sales were ₹4.15L over the last 7 days.")).toBeNull();
    expect(detectChoices("Why did Tuesday dip? Returns doubled that day.")).toBeNull();
    expect(detectChoices("What drove it?")).toBeNull();
  });
});

describe("clip", () => {
  it("cuts at a word boundary with an ellipsis", () => {
    expect(clip("How many new vs repeat customers", 24)).toBe("How many new vs repeat…");
    expect(clip("short", 24)).toBe("short");
  });
});

// ── Inbound ──────────────────────────────────────────────────────────────────

const envelope = (message: Record<string, unknown>) => ({
  object: "whatsapp_business_account",
  entry: [
    {
      changes: [
        {
          field: "messages",
          value: {
            metadata: { phone_number_id: "PNID" },
            contacts: [{ wa_id: "919876543210", profile: { name: "Founder" } }],
            messages: [{ from: "919876543210", id: "wamid.tap", timestamp: "1759579200", ...message }],
          },
        },
      ],
    },
  ],
});

describe("parseWebhookPayload — interactive replies", () => {
  it("routes a tapped list row as the full question it stands for", () => {
    const parsed = parseWebhookPayload(
      envelope({
        type: "interactive",
        context: { from: "PNID", id: "wamid.list" },
        interactive: { type: "list_reply", list_reply: { id: `q:${Q1}`, title: "What were the top…", description: Q1 } },
      }),
    );
    expect(parsed.inOrder).toHaveLength(1);
    expect(parsed.texts[0]).toMatchObject({
      kind: "text",
      text: Q1,
      quotedWamid: "wamid.list",
      timestamp: "1759579200",
      interactive: { type: "list_reply", id: `q:${Q1}`, title: "What were the top…" },
    });
  });

  it("routes a tapped button as the answer it stands for", () => {
    const parsed = parseWebhookPayload(
      envelope({ type: "interactive", interactive: { type: "button_reply", button_reply: { id: "a:Gross sales", title: "Gross sales" } } }),
    );
    expect(parsed.texts[0]).toMatchObject({ kind: "text", text: "Gross sales", interactive: { type: "button_reply" } });
  });

  it("leaves other interactive types unsupported, never answered", () => {
    const parsed = parseWebhookPayload(envelope({ type: "interactive", interactive: { type: "nfm_reply", nfm_reply: {} } }));
    expect(parsed.inOrder).toHaveLength(0);
    expect(parsed.unsupported[0]).toMatchObject({ type: "interactive:nfm_reply" });
  });
});

// ── Outbound ─────────────────────────────────────────────────────────────────

const CONFIG: CloudApiConfig = {
  accessToken: "TOKEN",
  phoneNumberId: "PNID",
  wabaId: null,
  verifyToken: "vt",
  appSecret: "as",
  graphVersion: "v21.0",
};

describe("createCloudSender.sendInteractive", () => {
  afterEach(() => {
    delete process.env.WHATSAPP_TEST_ALLOWLIST;
  });

  it("posts type interactive with the payload as built", async () => {
    const calls: { url: string; body: unknown }[] = [];
    const fetchImpl = vi.fn(async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return { ok: true, status: 200, json: async () => ({ messages: [{ id: "wamid.i" }] }) } as unknown as Response;
    }) as unknown as typeof fetch;
    const list = buildFollowUpList([Q1])!;
    const res = await createCloudSender(CONFIG, fetchImpl).sendInteractive!("919876543210", list);
    expect(res).toEqual({ ok: true, wamid: "wamid.i" });
    expect(calls[0]!.url).toBe("https://graph.facebook.com/v21.0/PNID/messages");
    expect(calls[0]!.body).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "919876543210",
      type: "interactive",
      interactive: list,
    });
  });

  it("refuses a recipient outside WHATSAPP_TEST_ALLOWLIST without calling Meta", async () => {
    process.env.WHATSAPP_TEST_ALLOWLIST = "911111111111";
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const res = await createCloudSender(CONFIG, fetchImpl).sendInteractive!("919876543210", buildFollowUpList([Q1])!);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/ALLOWLIST/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
