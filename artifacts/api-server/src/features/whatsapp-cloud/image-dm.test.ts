/**
 * Photos, end to end through the DM handler, with fakes at every boundary.
 *
 * Same discipline as audio-dm.test.ts: every module that would reach Postgres
 * or Gemini is vi.mock'd, and the three photo-specific collaborators — the
 * media downloader, the image reader and the object-storage stasher — are
 * injected, so this suite can never make a Graph API call, a real Gemini call
 * or an S3 PUT. It runs with no DATABASE_URL, no GEMINI_API_KEY, no S3
 * credentials and no WhatsApp number.
 *
 * What it is actually here to prove:
 *   - a stranger who sends a photo gets the same complete silence a stranger
 *     who sends text gets, and never costs a download, a model call or a write;
 *   - a photo rejoins the TEXT pipeline rather than a parallel one;
 *   - the answer model gets the PIXELS, not only Munim's reading of them —
 *     which is the whole difference from the audio path;
 *   - a failed stash degrades the answer instead of failing it;
 *   - every way reading can fail ends in an honest reply, not silence and not
 *     a throw.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type AnyMock = ReturnType<typeof vi.fn<(...args: never[]) => unknown>> &
  ((...args: never[]) => unknown);

/* eslint-disable no-var */
var askMock: AnyMock;
var storeMock: {
  appendMessage: AnyMock;
  getMessages: AnyMock;
  getOwnedThread: AnyMock;
  startBackgroundThread: AnyMock;
  updateThreadSummary: AnyMock;
};
/* eslint-enable no-var */

const fn = (impl?: (...args: never[]) => unknown): AnyMock =>
  (impl ? vi.fn(impl) : vi.fn()) as AnyMock;

vi.mock("../ask/ask-service.js", () => ({
  ACTIVE_CONTEXT_MAX_ANSWERS: 3,
  askQuestion: (...args: unknown[]) => askMock(...(args as never[])),
  buildActiveContextBlock: (answers: unknown[]) =>
    Array.isArray(answers) && answers.length > 0 ? `ACTIVE CONTEXT (${answers.length})` : undefined,
}));

vi.mock("../ask/conversation-store.js", () => ({
  appendMessage: (...args: unknown[]) => storeMock.appendMessage(...(args as never[])),
  getMessages: (...args: unknown[]) => storeMock.getMessages(...(args as never[])),
  getOwnedThread: (...args: unknown[]) => storeMock.getOwnedThread(...(args as never[])),
  startBackgroundThread: (...args: unknown[]) => storeMock.startBackgroundThread(...(args as never[])),
  updateThreadSummary: (...args: unknown[]) => storeMock.updateThreadSummary(...(args as never[])),
}));

// conversation-memory.ts is REAL here, same as audio-dm.test.ts — only the
// Gemini client behind it is faked, since that module throws at import
// without a key.
vi.mock("@workspace/integrations-gemini-ai", () => ({
  ai: { models: { generateContent: vi.fn(async () => ({ text: "rolled-up summary" })) } },
}));

vi.mock("./identity-store.js", () => ({
  resolveIdentity: vi.fn(async () => null),
  setActiveThread: vi.fn(async () => undefined),
  clearActiveThread: vi.fn(async () => undefined),
}));

vi.mock("../ask/user-memory-store.js", () => ({
  getUserMemory: vi.fn(async () => null),
  clearUserMemory: vi.fn(async () => undefined),
  saveUserMemory: vi.fn(async () => undefined),
  markThreadMemoryFolded: vi.fn(async () => undefined),
}));

const { handleInboundImageDm } = await import("./dm-handler.js");
const { IMAGE_TOO_LARGE_TEXT, IMAGE_UNAVAILABLE_TEXT, IMAGE_UNCLEAR_TEXT, IMPLICIT_IMAGE_QUESTION } =
  await import("./dm-core.js");
import type { AttachmentMeta } from "../ask/conversation-store.js";
import type { InboundImageMessage } from "./inbound-parse.js";
import type { MediaDownloadResult, MediaDownloader } from "./media-client.js";
import type { ImageReadResult } from "./read-image.js";
import type { ImageStasher } from "./image-store.js";
import type { SendTextResult } from "./cloud-client.js";

// ── Fixtures ──────────────────────────────────────────────────────────────────

const photo = (over: Partial<InboundImageMessage> = {}): InboundImageMessage => ({
  wamid: "wamid.image.1",
  from: "919876543210",
  phoneNumberId: "PNID",
  timestamp: "1757000000",
  mediaId: "MEDIA-IMG",
  mimeType: "image/jpeg",
  ...over,
  // After the spread, for the same reason as audio-dm.test.ts's fixture:
  // Partial<> would widen `kind` to include undefined.
  kind: "image",
});

const SEEN = "a shelf of biscuit packets, roughly a third full";

const okAnswer = (text: string): Record<string, unknown> => ({
  answer: text,
  failed: false,
  tableData: null,
  chartData: null,
  followUps: [],
});

function fakeSender(): {
  sent: { to: string; body: string }[];
  sendText: (to: string, body: string) => Promise<SendTextResult>;
} {
  const sent: { to: string; body: string }[] = [];
  return {
    sent,
    async sendText(to, body) {
      sent.push({ to, body });
      return { ok: true, wamid: `wamid.out.${sent.length}` };
    },
  };
}

/** A downloader that records every call, so "was this even reached?" is testable. */
function fakeMedia(result?: MediaDownloadResult): MediaDownloader & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async download(mediaId: string) {
      calls.push(mediaId);
      return result ?? { ok: true, bytes: Buffer.from("fake-jpeg-bytes"), mimeType: "image/jpeg" };
    },
  };
}

function fakeReader(result?: ImageReadResult): {
  calls: { mimeType: string; bytes: number }[];
  readImage: (m: { bytes: Buffer; mimeType: string }) => Promise<ImageReadResult>;
} {
  const calls: { mimeType: string; bytes: number }[] = [];
  return {
    calls,
    async readImage(m) {
      calls.push({ mimeType: m.mimeType, bytes: m.bytes.length });
      return result ?? { ok: true, seen: SEEN };
    },
  };
}

const STASHED: AttachmentMeta = {
  objectPath: "/bucket/private/ask-attachments/user-1/abc",
  name: "whatsapp-photo-image1.jpg",
  mimeType: "image/jpeg",
  size: 15,
};

function fakeStash(result: AttachmentMeta | null = STASHED): {
  calls: { userId: string; wamid: string }[];
  stashImage: ImageStasher;
} {
  const calls: { userId: string; wamid: string }[] = [];
  return {
    calls,
    async stashImage(userId, _media, wamid) {
      calls.push({ userId, wamid });
      return result;
    },
  };
}

const IDENTITY = {
  identityId: "identity-1",
  userId: "user-1",
  phone: "919876543210",
  activeThreadId: null as string | null,
  lastMessageAt: null as Date | null,
};

beforeEach(() => {
  askMock = fn(async () => okAnswer("That shelf is running low — 3 of 11 facings are empty."));
  storeMock = {
    appendMessage: fn(async () => ({ id: "msg-1" })),
    getMessages: fn(async () => []),
    getOwnedThread: fn(async () => undefined),
    startBackgroundThread: fn(async () => ({
      id: "thread-new",
      summary: null,
      summarizedMessageCount: 0,
    })),
    updateThreadSummary: fn(async () => undefined),
  };
});

// ── Q6: a stranger sending a photo gets silence, same as a stranger typing ────
//
// The regression this file exists for. Every failure path added for photos is
// a new place a reply could escape, and the only thing stopping a stranger
// from receiving one is that identity is resolved BEFORE the download, the
// model call and the object-storage write.

describe("unrecognised sender who sends a photo", () => {
  it("sends NOTHING, and never downloads, reads or stores the image", async () => {
    const sender = fakeSender();
    const media = fakeMedia();
    const reader = fakeReader();
    const stash = fakeStash();

    const outcome = await handleInboundImageDm(photo(), {
      sender,
      media,
      readImage: reader.readImage,
      stashImage: stash.stashImage,
      resolveIdentity: async () => null,
    });

    expect(outcome).toEqual({ kind: "ignored", reason: "not-allowlisted" });
    expect(sender.sent).toEqual([]);
    // Not merely "no reply": a stranger must not be able to spend our
    // bandwidth, our Gemini quota or our object storage by sending a picture.
    expect(media.calls).toEqual([]);
    expect(reader.calls).toEqual([]);
    expect(stash.calls).toEqual([]);
    expect(askMock).not.toHaveBeenCalled();
  });

  it("still says nothing when the photo would have failed to read", async () => {
    // The trap this guards: ordering the pipeline download -> read -> identity
    // would hand a stranger "I couldn't make sense of that image", turning the
    // silence rule off for anyone who sends a photo instead of text.
    const sender = fakeSender();

    const outcome = await handleInboundImageDm(photo(), {
      sender,
      media: fakeMedia({ ok: false, reason: "unavailable" }),
      readImage: fakeReader({ ok: false, reason: "error" }).readImage,
      stashImage: fakeStash().stashImage,
      resolveIdentity: async () => null,
    });

    expect(outcome).toEqual({ kind: "ignored", reason: "not-allowlisted" });
    expect(sender.sent).toEqual([]);
  });

  it("stays silent for a CAPTIONED photo too — a caption is not a credential", async () => {
    const sender = fakeSender();
    const outcome = await handleInboundImageDm(photo({ caption: "what is this worth?" }), {
      sender,
      media: fakeMedia(),
      readImage: fakeReader().readImage,
      stashImage: fakeStash().stashImage,
      resolveIdentity: async () => null,
    });

    expect(outcome).toEqual({ kind: "ignored", reason: "not-allowlisted" });
    expect(sender.sent).toEqual([]);
  });

  it("treats an identity lookup failure as an error, not as a rejected sender", async () => {
    const sender = fakeSender();
    const media = fakeMedia();

    const outcome = await handleInboundImageDm(photo(), {
      sender,
      media,
      readImage: fakeReader().readImage,
      stashImage: fakeStash().stashImage,
      resolveIdentity: async () => {
        throw new Error("connection terminated");
      },
    });

    expect(outcome).toEqual({ kind: "failed", reason: "identity-lookup-failed" });
    expect(sender.sent).toEqual([]);
    expect(media.calls).toEqual([]);
  });
});

// ── The happy path rejoins the text pipeline, and carries the pixels ──────────

describe("recognised sender's photo", () => {
  it("downloads, reads, echoes what it saw, then answers", async () => {
    const sender = fakeSender();
    const media = fakeMedia();
    const reader = fakeReader();

    const outcome = await handleInboundImageDm(photo({ caption: "is this shelf understocked?" }), {
      sender,
      media,
      readImage: reader.readImage,
      stashImage: fakeStash().stashImage,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });

    expect(outcome).toMatchObject({ kind: "answered", threadId: "thread-new" });
    expect(media.calls).toEqual(["MEDIA-IMG"]);
    expect(reader.calls).toEqual([{ mimeType: "image/jpeg", bytes: 15 }]);

    const [question, opts] = askMock.mock.calls[0]! as unknown as [string, Record<string, unknown>];
    expect(question).toContain("is this shelf understocked?");
    expect(question).toContain(SEEN);
    expect(opts).toMatchObject({ threadId: "thread-new", destination: "none" });

    // Echo first, answer second — and the echo carries MUNIM'S READING, not
    // the user's caption. The photo is already on their screen; what Munim
    // made of it is not, and a misreading is otherwise invisible behind a
    // confident answer.
    expect(sender.sent[0]!.body).toBe(`_Looking at: ${SEEN}_`);
    expect(sender.sent[0]!.body).not.toContain("understocked");
    expect(sender.sent[1]!.body).toContain("3 of 11 facings");
  });

  it("hands the ACTUAL PIXELS to the ask pipeline, not just the reading", async () => {
    // The whole difference from the audio path. A voice note's words ARE the
    // question and the audio can be discarded; a photo carries more than any
    // description of it, so the answer model gets the image itself through the
    // same attachment mechanism a web upload uses.
    const stash = fakeStash();

    await handleInboundImageDm(photo(), {
      sender: fakeSender(),
      media: fakeMedia(),
      readImage: fakeReader().readImage,
      stashImage: stash.stashImage,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });

    // Stashed under the RESOLVED user, which is what makes the object path's
    // ownership check meaningful.
    expect(stash.calls).toEqual([{ userId: "user-1", wamid: "wamid.image.1" }]);

    const [, opts] = askMock.mock.calls[0]! as unknown as [string, Record<string, unknown>];
    expect(opts["attachments"]).toEqual([STASHED]);
  });

  it("persists the photo on the user's turn, so a later follow-up can still see it", async () => {
    await handleInboundImageDm(photo({ caption: "how much stock is left here?" }), {
      sender: fakeSender(),
      media: fakeMedia(),
      readImage: fakeReader().readImage,
      stashImage: fakeStash().stashImage,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });

    const [, userTurn] = storeMock.appendMessage.mock.calls[0]! as unknown as [
      string,
      { role: string; text: string; attachments?: AttachmentMeta[] },
    ];
    expect(userTurn.role).toBe("user");
    expect(userTurn.text).toContain("how much stock is left here?");
    expect(userTurn.attachments).toEqual([STASHED]);
  });

  it("replays an EARLIER turn's photo into history — 'the one on the right' keeps working", async () => {
    storeMock.getOwnedThread = fn(async () => ({
      id: "thread-existing",
      summary: null,
      summarizedMessageCount: 0,
    }));
    const earlier: AttachmentMeta = { ...STASHED, objectPath: "/bucket/private/ask-attachments/user-1/older" };
    storeMock.getMessages = fn(async () => [
      { id: "m1", role: "user", text: "what is this?", answer: null, attachments: [earlier] },
      { id: "m2", role: "munim", text: "a shelf", answer: { answer: "a shelf" }, attachments: [] },
    ]);

    await handleInboundImageDm(photo(), {
      sender: fakeSender(),
      media: fakeMedia(),
      readImage: fakeReader().readImage,
      stashImage: fakeStash().stashImage,
      resolveIdentity: async () => ({
        ...IDENTITY,
        activeThreadId: "thread-existing",
        lastMessageAt: new Date(Date.now() - 60_000),
      }),
    });

    const [, opts] = askMock.mock.calls[0]! as unknown as [string, Record<string, unknown>];
    const history = opts["history"] as { attachments?: AttachmentMeta[] }[];
    expect(history[0]!.attachments).toEqual([earlier]);
  });

  it("answers a CAPTIONLESS photo with the implicit open question", async () => {
    // Documented choice: a bare photo is a question, not a prompt for one.
    const sender = fakeSender();
    const outcome = await handleInboundImageDm(photo(), {
      sender,
      media: fakeMedia(),
      readImage: fakeReader().readImage,
      stashImage: fakeStash().stashImage,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });

    expect(outcome).toMatchObject({ kind: "answered" });
    const [question] = askMock.mock.calls[0]! as unknown as [string];
    expect(question.startsWith(IMPLICIT_IMAGE_QUESTION)).toBe(true);
    // It must never reach the engine as an empty ask — the planner's fallback
    // for one is a full data digest, i.e. "the bot ignored me".
    expect(question.trim().length).toBeGreaterThan(0);
  });

  it("continues the pointed-at thread, exactly as a typed follow-up would", async () => {
    storeMock.getOwnedThread = fn(async () => ({
      id: "thread-existing",
      summary: null,
      summarizedMessageCount: 0,
    }));
    storeMock.getMessages = fn(async () => [
      { id: "m1", role: "user", text: "revenue yesterday", answer: null, attachments: [] },
      { id: "m2", role: "munim", text: "₹4.2L", answer: { answer: "₹4.2L" }, attachments: [] },
    ]);

    await handleInboundImageDm(photo({ caption: "and this display?" }), {
      sender: fakeSender(),
      media: fakeMedia(),
      readImage: fakeReader().readImage,
      stashImage: fakeStash().stashImage,
      resolveIdentity: async () => ({
        ...IDENTITY,
        activeThreadId: "thread-existing",
        lastMessageAt: new Date(Date.now() - 60_000),
      }),
    });

    expect(storeMock.startBackgroundThread).not.toHaveBeenCalled();
    const [, opts] = askMock.mock.calls[0]! as unknown as [string, Record<string, unknown>];
    expect(opts["threadId"]).toBe("thread-existing");
    expect(opts["activeContext"]).toBe("ACTIVE CONTEXT (1)");
  });

  it("a photo captioned `new` is a photo, not a reset", async () => {
    const clearActiveThread = vi.fn(async () => undefined);
    const outcome = await handleInboundImageDm(photo({ caption: "new" }), {
      sender: fakeSender(),
      media: fakeMedia(),
      readImage: fakeReader().readImage,
      stashImage: fakeStash().stashImage,
      resolveIdentity: async () => ({ ...IDENTITY, activeThreadId: "t1", lastMessageAt: new Date() }),
      clearActiveThread,
    });

    expect(outcome).toMatchObject({ kind: "answered" });
    expect(clearActiveThread).not.toHaveBeenCalled();
  });
});

// ── The stash is allowed to fail; the answer is not ───────────────────────────

describe("when the photo cannot be stored", () => {
  it("still answers, grounded on the reading, with no attachment", async () => {
    const sender = fakeSender();
    const outcome = await handleInboundImageDm(photo(), {
      sender,
      media: fakeMedia(),
      readImage: fakeReader().readImage,
      stashImage: fakeStash(null).stashImage,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });

    // Object storage being briefly unreachable costs the user fidelity, not
    // their answer — the reading is still in the question.
    expect(outcome).toMatchObject({ kind: "answered" });
    const [question, opts] = askMock.mock.calls[0]! as unknown as [string, Record<string, unknown>];
    expect(question).toContain(SEEN);
    expect(opts["attachments"]).toBeUndefined();
  });

  it("degrades the same way when the stasher throws instead of returning null", async () => {
    const outcome = await handleInboundImageDm(photo(), {
      sender: fakeSender(),
      media: fakeMedia(),
      readImage: fakeReader().readImage,
      stashImage: async () => {
        throw new Error("S3 timeout");
      },
      resolveIdentity: async () => ({ ...IDENTITY }),
    });

    expect(outcome).toMatchObject({ kind: "answered" });
    expect(askMock).toHaveBeenCalled();
  });
});

// ── Failure replies: honest, never silence, never a throw ─────────────────────

describe("when a photo cannot be answered", () => {
  it("replies honestly when the media cannot be fetched, and skips the model call", async () => {
    const sender = fakeSender();
    const reader = fakeReader();
    const stash = fakeStash();

    const outcome = await handleInboundImageDm(photo(), {
      sender,
      media: fakeMedia({ ok: false, reason: "unavailable", error: "HTTP 404" }),
      readImage: reader.readImage,
      stashImage: stash.stashImage,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });

    expect(outcome).toEqual({ kind: "failed", reason: "image-unavailable" });
    expect(sender.sent.map((s) => s.body)).toEqual([IMAGE_UNAVAILABLE_TEXT]);
    expect(reader.calls).toEqual([]);
    expect(stash.calls).toEqual([]);
    expect(askMock).not.toHaveBeenCalled();
  });

  it("says the image is too big when it is, rather than blaming its clarity", async () => {
    const sender = fakeSender();
    const outcome = await handleInboundImageDm(photo(), {
      sender,
      media: fakeMedia({ ok: false, reason: "too-large" }),
      readImage: fakeReader().readImage,
      stashImage: fakeStash().stashImage,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });

    expect(outcome).toEqual({ kind: "failed", reason: "image-too-large" });
    expect(sender.sent.map((s) => s.body)).toEqual([IMAGE_TOO_LARGE_TEXT]);
  });

  const readFailures: { label: string; result: ImageReadResult; reason: string }[] = [
    { label: "a model error", result: { ok: false, reason: "error" }, reason: "image-read-error" },
    { label: "a blank photo", result: { ok: false, reason: "empty" }, reason: "image-read-empty" },
    {
      label: "an unusable format",
      result: { ok: false, reason: "unsupported-format" },
      reason: "image-read-unsupported-format",
    },
  ];

  it.each(readFailures)("replies honestly on $label and never reaches the planner", async ({
    result,
    reason,
  }) => {
    const sender = fakeSender();
    const stash = fakeStash();

    const outcome = await handleInboundImageDm(photo(), {
      sender,
      media: fakeMedia(),
      readImage: fakeReader(result).readImage,
      stashImage: stash.stashImage,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });

    expect(outcome).toEqual({ kind: "failed", reason });
    // One honest line — not silence, which a user who just sent a photo would
    // read as the bot being broken.
    expect(sender.sent.map((s) => s.body)).toEqual([IMAGE_UNCLEAR_TEXT]);
    expect(askMock).not.toHaveBeenCalled();
    // Nothing is persisted or stored: an unread photo is not a conversation
    // turn, and there is no reason to keep bytes we could make nothing of.
    expect(storeMock.appendMessage).not.toHaveBeenCalled();
    expect(stash.calls).toEqual([]);
  });

  it("never throws, even if the downloader breaks its own never-throws contract", async () => {
    const sender = fakeSender();
    const outcome = await handleInboundImageDm(photo(), {
      sender,
      media: {
        async download(): Promise<MediaDownloadResult> {
          throw new Error("socket hang up");
        },
      },
      readImage: fakeReader().readImage,
      stashImage: fakeStash().stashImage,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });

    // The webhook has already 200'd; a rejection here would be an unhandled
    // rejection, and a message that reliably throws would have Meta
    // redelivering it forever.
    expect(outcome.kind).toBe("failed");
    expect(sender.sent.map((s) => s.body)).toEqual([IMAGE_UNCLEAR_TEXT]);
  });

  it("never throws when the reader does", async () => {
    const sender = fakeSender();
    const outcome = await handleInboundImageDm(photo(), {
      sender,
      media: fakeMedia(),
      readImage: async () => {
        throw new Error("gemini exploded");
      },
      stashImage: fakeStash().stashImage,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });

    expect(outcome).toEqual({ kind: "failed", reason: "gemini exploded" });
    expect(sender.sent.map((s) => s.body)).toEqual([IMAGE_UNCLEAR_TEXT]);
  });
});
