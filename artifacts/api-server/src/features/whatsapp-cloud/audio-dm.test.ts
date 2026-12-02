/**
 * Voice notes, end to end through the DM handler, with fakes at every boundary.
 *
 * Same discipline as dm-handler.test.ts: every module that would reach Postgres
 * or Gemini is vi.mock'd, and the two audio-specific collaborators — the media
 * downloader and the transcriber — are injected, so this suite can never make
 * a Graph API call or a real transcription. It runs with no DATABASE_URL, no
 * GEMINI_API_KEY and no WhatsApp number.
 *
 * What it is actually here to prove:
 *   - a stranger who sends audio gets the same complete silence a stranger who
 *     sends text gets, and never costs a download or a model call;
 *   - a transcript rejoins the TEXT pipeline rather than a parallel one, so
 *     commands, greetings and thread continuity behave identically;
 *   - every way transcription can fail ends in an honest reply, not silence
 *     and not a throw.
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

// conversation-memory.ts is REAL here, same as dm-handler.test.ts — the
// batched fold-in (rollConversationMemory) is exercised for real; only the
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

// The persona store imports @workspace/db; faked so a voice note that never
// hits the memory/forget commands stays database-free (same reasoning as
// dm-handler.test.ts's identical mock).
vi.mock("../ask/user-memory-store.js", () => ({
  getUserMemory: vi.fn(async () => null),
  clearUserMemory: vi.fn(async () => undefined),
  saveUserMemory: vi.fn(async () => undefined),
  markThreadMemoryFolded: vi.fn(async () => undefined),
}));

const { handleInboundAudioDm } = await import("./dm-handler.js");
const { AUDIO_TOO_LARGE_TEXT, AUDIO_UNAVAILABLE_TEXT, AUDIO_UNCLEAR_TEXT } = await import("./dm-core.js");
import type { InboundAudioMessage } from "./inbound-parse.js";
import type { MediaDownloadResult, MediaDownloader } from "./media-client.js";
import type { TranscriptionResult } from "./transcribe.js";
import type { SendTextResult } from "./cloud-client.js";

// ── Fixtures ──────────────────────────────────────────────────────────────────

const voiceNote = (over: Partial<InboundAudioMessage> = {}): InboundAudioMessage => ({
  wamid: "wamid.audio.1",
  from: "919876543210",
  phoneNumberId: "PNID",
  timestamp: "1757000000",
  mediaId: "MEDIA-1",
  mimeType: "audio/ogg; codecs=opus",
  voice: true,
  ...over,
  // After the spread: Partial<> would otherwise widen `kind` to include
  // undefined, and this fixture is an audio message by definition.
  kind: "audio",
});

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
      return result ?? { ok: true, bytes: Buffer.from("fake-opus-bytes"), mimeType: "audio/ogg" };
    },
  };
}

function fakeTranscriber(result?: TranscriptionResult): {
  calls: { mimeType: string; bytes: number }[];
  transcribe: (m: { bytes: Buffer; mimeType: string }) => Promise<TranscriptionResult>;
} {
  const calls: { mimeType: string; bytes: number }[] = [];
  return {
    calls,
    async transcribe(m) {
      calls.push({ mimeType: m.mimeType, bytes: m.bytes.length });
      return result ?? { ok: true, text: "what was revenue yesterday" };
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
  askMock = fn(async () => okAnswer("Revenue was ₹4.2L."));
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

// ── Q6: a stranger sending audio gets silence, same as a stranger typing ──────
//
// This is the regression this whole file exists for. Every failure path added
// for voice notes is a new place a reply could escape, and the only thing
// stopping a stranger from receiving one is that identity is resolved BEFORE
// the download and the transcription.

describe("unrecognised sender who sends a voice note", () => {
  it("sends NOTHING, and never downloads or transcribes", async () => {
    const sender = fakeSender();
    const media = fakeMedia();
    const transcriber = fakeTranscriber();

    const outcome = await handleInboundAudioDm(voiceNote(), {
      sender,
      media,
      transcribe: transcriber.transcribe,
      resolveIdentity: async () => null,
    });

    expect(outcome).toEqual({ kind: "ignored", reason: "not-allowlisted" });
    expect(sender.sent).toEqual([]);
    // Not merely "no reply": a stranger must not be able to spend our
    // bandwidth or our Gemini quota by holding the mic button.
    expect(media.calls).toEqual([]);
    expect(transcriber.calls).toEqual([]);
    expect(askMock).not.toHaveBeenCalled();
  });

  it("still says nothing when the audio would have failed to transcribe", async () => {
    // The trap this guards: ordering the pipeline download -> transcribe ->
    // identity would hand a stranger "I couldn't make that out", turning the
    // silence rule off for anyone who sends audio instead of text.
    const sender = fakeSender();
    const media = fakeMedia({ ok: false, reason: "unavailable" });
    const transcriber = fakeTranscriber({ ok: false, reason: "error" });

    const outcome = await handleInboundAudioDm(voiceNote(), {
      sender,
      media,
      transcribe: transcriber.transcribe,
      resolveIdentity: async () => null,
    });

    expect(outcome).toEqual({ kind: "ignored", reason: "not-allowlisted" });
    expect(sender.sent).toEqual([]);
  });

  it("treats an identity lookup failure as an error, not as a rejected sender", async () => {
    const sender = fakeSender();
    const media = fakeMedia();

    const outcome = await handleInboundAudioDm(voiceNote(), {
      sender,
      media,
      transcribe: fakeTranscriber().transcribe,
      resolveIdentity: async () => {
        throw new Error("connection terminated");
      },
    });

    expect(outcome).toEqual({ kind: "failed", reason: "identity-lookup-failed" });
    expect(sender.sent).toEqual([]);
    expect(media.calls).toEqual([]);
  });
});

// ── The happy path rejoins the text pipeline ──────────────────────────────────

describe("recognised sender's voice note", () => {
  it("downloads, transcribes, echoes what it heard, then answers", async () => {
    const sender = fakeSender();
    const media = fakeMedia();
    const transcriber = fakeTranscriber({ ok: true, text: "what was revenue yesterday" });

    const outcome = await handleInboundAudioDm(voiceNote(), {
      sender,
      media,
      transcribe: transcriber.transcribe,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });

    expect(outcome).toMatchObject({ kind: "answered", threadId: "thread-new" });
    expect(media.calls).toEqual(["MEDIA-1"]);
    expect(transcriber.calls).toEqual([{ mimeType: "audio/ogg", bytes: 15 }]);

    // The transcript is what reaches the engine — identical to the typed case.
    const [question, opts] = askMock.mock.calls[0]!;
    expect(question).toBe("what was revenue yesterday");
    expect(opts).toMatchObject({ threadId: "thread-new", destination: "none" });

    // Echo first, answer second. Without the echo, a mis-transcription
    // produces a confident answer to a question the user never asked with
    // nothing on screen to explain it.
    expect(sender.sent[0]!.body).toBe("_Heard: “what was revenue yesterday”_");
    expect(sender.sent[1]!.body).toContain("Revenue was *₹4.2L*.");
  });

  it("stores the transcript as the user's turn, so history reads as a conversation", async () => {
    await handleInboundAudioDm(voiceNote(), {
      sender: fakeSender(),
      media: fakeMedia(),
      transcribe: fakeTranscriber({ ok: true, text: "how did the Indiranagar store do" }).transcribe,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });

    const [, userTurn] = storeMock.appendMessage.mock.calls[0]! as unknown as [
      string,
      { role: string; text: string },
    ];
    expect(userTurn).toMatchObject({ role: "user", text: "how did the Indiranagar store do" });
  });

  it("answers a SHARED audio file too, not only a press-and-hold voice note", async () => {
    // Documented choice: `voice: false` (a file the user attached rather than
    // recorded) is answered identically. The flag is carried for logging, not
    // for gating.
    const sender = fakeSender();
    const outcome = await handleInboundAudioDm(voiceNote({ voice: false, mimeType: "audio/mpeg" }), {
      sender,
      media: fakeMedia({ ok: true, bytes: Buffer.from("mp3"), mimeType: "audio/mpeg" }),
      transcribe: fakeTranscriber().transcribe,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });
    expect(outcome).toMatchObject({ kind: "answered" });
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

    await handleInboundAudioDm(voiceNote(), {
      sender: fakeSender(),
      media: fakeMedia(),
      transcribe: fakeTranscriber({ ok: true, text: "and last week?" }).transcribe,
      resolveIdentity: async () => ({
        ...IDENTITY,
        activeThreadId: "thread-existing",
        lastMessageAt: new Date(Date.now() - 60_000),
      }),
    });

    expect(storeMock.startBackgroundThread).not.toHaveBeenCalled();
    const [, opts] = askMock.mock.calls[0]! as unknown as [string, Record<string, unknown>];
    expect(opts["threadId"]).toBe("thread-existing");
    expect(opts["history"]).toHaveLength(2);
    expect(opts["activeContext"]).toBe("ACTIVE CONTEXT (1)");
  });

  it("truncates a very long transcript in the echo but asks the whole thing", async () => {
    const long = `${"sales ".repeat(120)}please`;
    const sender = fakeSender();
    await handleInboundAudioDm(voiceNote(), {
      sender,
      media: fakeMedia(),
      transcribe: fakeTranscriber({ ok: true, text: long }).transcribe,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });

    expect(sender.sent[0]!.body).toContain("…");
    expect(sender.sent[0]!.body.length).toBeLessThan(450);
    // The model still gets every word — only the echo is shortened.
    expect(askMock.mock.calls[0]![0]).toBe(long);
  });
});

// ── Commands survive the round trip through audio ─────────────────────────────

describe("a spoken command is still a command", () => {
  it("a transcribed greeting hits the code greeting, not the planner", async () => {
    const sender = fakeSender();
    const outcome = await handleInboundAudioDm(voiceNote(), {
      sender,
      media: fakeMedia(),
      transcribe: fakeTranscriber({ ok: true, text: "hi" }).transcribe,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });

    expect(outcome).toEqual({ kind: "command", command: "greeting" });
    // The whole reason the transcript rejoins the text path rather than going
    // straight to ask(): a spoken "hi" must not become a full data digest.
    expect(askMock).not.toHaveBeenCalled();
    expect(sender.sent[1]!.body).toContain("I'm Munim");
  });

  it("a transcribed `new` resets the conversation without an empty thread", async () => {
    const clearActiveThread = vi.fn(async () => undefined);
    const outcome = await handleInboundAudioDm(voiceNote(), {
      sender: fakeSender(),
      media: fakeMedia(),
      transcribe: fakeTranscriber({ ok: true, text: "new" }).transcribe,
      resolveIdentity: async () => ({ ...IDENTITY, activeThreadId: "t1", lastMessageAt: new Date() }),
      clearActiveThread,
    });

    expect(outcome).toEqual({ kind: "command", command: "new" });
    expect(clearActiveThread).toHaveBeenCalledWith("identity-1");
    expect(storeMock.startBackgroundThread).not.toHaveBeenCalled();
  });

  it("a transcript with a trailing full stop still matches — Gemini punctuates speech", async () => {
    // Real transcripts arrive as "Hi." rather than "hi"; parseDmCommand's
    // lowercase + trailing-punctuation strip is what makes the spoken form
    // behave like the typed one.
    const outcome = await handleInboundAudioDm(voiceNote(), {
      sender: fakeSender(),
      media: fakeMedia(),
      transcribe: fakeTranscriber({ ok: true, text: "Hello." }).transcribe,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });
    expect(outcome).toEqual({ kind: "command", command: "greeting" });
  });
});

// ── Failure replies: honest, never silence, never a throw ─────────────────────

describe("when a voice note cannot be answered", () => {
  it("replies honestly when the media cannot be fetched, and skips transcription", async () => {
    const sender = fakeSender();
    const transcriber = fakeTranscriber();

    const outcome = await handleInboundAudioDm(voiceNote(), {
      sender,
      media: fakeMedia({ ok: false, reason: "unavailable", error: "HTTP 404" }),
      transcribe: transcriber.transcribe,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });

    expect(outcome).toEqual({ kind: "failed", reason: "audio-unavailable" });
    expect(sender.sent.map((s) => s.body)).toEqual([AUDIO_UNAVAILABLE_TEXT]);
    expect(transcriber.calls).toEqual([]);
    expect(askMock).not.toHaveBeenCalled();
  });

  it("says the clip is too long when it is, rather than blaming the audio quality", async () => {
    const sender = fakeSender();
    const outcome = await handleInboundAudioDm(voiceNote(), {
      sender,
      media: fakeMedia({ ok: false, reason: "too-large" }),
      transcribe: fakeTranscriber().transcribe,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });

    expect(outcome).toEqual({ kind: "failed", reason: "audio-too-large" });
    expect(sender.sent.map((s) => s.body)).toEqual([AUDIO_TOO_LARGE_TEXT]);
  });

  const transcriptionFailures: { label: string; result: TranscriptionResult; reason: string }[] = [
    { label: "a model error", result: { ok: false, reason: "error" }, reason: "transcription-error" },
    { label: "silence", result: { ok: false, reason: "empty" }, reason: "transcription-empty" },
    {
      label: "an unusable format",
      result: { ok: false, reason: "unsupported-format" },
      reason: "transcription-unsupported-format",
    },
  ];

  it.each(transcriptionFailures)("replies honestly on $label and never reaches the planner", async ({
    result,
    reason,
  }) => {
    const sender = fakeSender();

    const outcome = await handleInboundAudioDm(voiceNote(), {
      sender,
      media: fakeMedia(),
      transcribe: fakeTranscriber(result).transcribe,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });

    expect(outcome).toEqual({ kind: "failed", reason });
    // One honest line — not silence, which a user who just held the mic button
    // would read as the bot being broken.
    expect(sender.sent.map((s) => s.body)).toEqual([AUDIO_UNCLEAR_TEXT]);
    expect(askMock).not.toHaveBeenCalled();
    // Nothing is persisted: a failed transcription is not a conversation turn.
    expect(storeMock.appendMessage).not.toHaveBeenCalled();
  });

  it("treats an all-whitespace transcript as unheard rather than asking an empty question", async () => {
    // An empty ask makes the planner fall back to a full data digest — the
    // "the bot ignored me" behaviour the greeting branch exists to prevent.
    const sender = fakeSender();
    const outcome = await handleInboundAudioDm(voiceNote(), {
      sender,
      media: fakeMedia(),
      transcribe: fakeTranscriber({ ok: true, text: "   \n  " }).transcribe,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });

    expect(outcome).toEqual({ kind: "failed", reason: "transcription-empty" });
    expect(sender.sent.map((s) => s.body)).toEqual([AUDIO_UNCLEAR_TEXT]);
    expect(askMock).not.toHaveBeenCalled();
  });

  it("never throws, even if the downloader breaks its own never-throws contract", async () => {
    const sender = fakeSender();
    const outcome = await handleInboundAudioDm(voiceNote(), {
      sender,
      media: {
        async download(): Promise<MediaDownloadResult> {
          throw new Error("socket hang up");
        },
      },
      transcribe: fakeTranscriber().transcribe,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });

    // The webhook has already 200'd; a rejection here would be an unhandled
    // rejection, and a message that reliably throws would have Meta
    // redelivering it forever.
    expect(outcome.kind).toBe("failed");
    expect(sender.sent.map((s) => s.body)).toEqual([AUDIO_UNCLEAR_TEXT]);
  });

  it("never throws when the transcriber does", async () => {
    const sender = fakeSender();
    const outcome = await handleInboundAudioDm(voiceNote(), {
      sender,
      media: fakeMedia(),
      transcribe: async () => {
        throw new Error("gemini exploded");
      },
      resolveIdentity: async () => ({ ...IDENTITY }),
    });

    expect(outcome).toEqual({ kind: "failed", reason: "gemini exploded" });
    expect(sender.sent.map((s) => s.body)).toEqual([AUDIO_UNCLEAR_TEXT]);
  });
});
