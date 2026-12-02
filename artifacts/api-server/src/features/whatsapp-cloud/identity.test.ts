/**
 * Identity resolution and thread routing — the two decisions that decide who
 * reaches the LLM and where their words land.
 *
 * Imports only the pure modules (phone.ts, dm-core.ts). Nothing here touches
 * @workspace/db, so the suite runs in a worktree with no DATABASE_URL and can
 * never reach the shared Neon instance.
 */
import { describe, expect, it } from "vitest";
import { maskPhone, normalisePhone } from "./phone.js";
import {
  classifySender,
  composeImageQuestion,
  decideThread,
  parseDmCommand,
  seenEchoText,
  DEFAULT_THREAD_IDLE_MS,
  IMPLICIT_IMAGE_QUESTION,
} from "./dm-core.js";

describe("normalisePhone", () => {
  it("maps every way a human writes one number onto the key Meta sends", () => {
    // This is the whole point of the module: the admin's typed form and
    // Meta's `from` must collide, or a legitimate sender is a stranger.
    const metaFormat = "919876543210";
    for (const written of [
      "+91 98765 43210",
      "+919876543210",
      "0091-98765-43210",
      "91 (98765) 43210",
      "919876543210",
    ]) {
      expect(normalisePhone(written)).toBe(metaFormat);
    }
  });

  it("rejects anything too short or too long to be an E.164 number", () => {
    expect(normalisePhone("1234567")).toBeNull(); // 7 digits
    expect(normalisePhone("1234567890123456")).toBeNull(); // 16 digits
    expect(normalisePhone("")).toBeNull();
    expect(normalisePhone("not a number")).toBeNull();
    expect(normalisePhone(null)).toBeNull();
    expect(normalisePhone(undefined)).toBeNull();
  });

  it("accepts the boundaries", () => {
    expect(normalisePhone("12345678")).toBe("12345678"); // 8
    expect(normalisePhone("123456789012345")).toBe("123456789012345"); // 15
  });

  it("does not silently coerce an unparseable number to a truthy string", () => {
    // A permissive fallback here would be an access-control bug, not a
    // formatting one: "" or "abc" must never become a lookup key that could
    // match a row.
    expect(normalisePhone("abc")).toBeNull();
  });
});

describe("maskPhone", () => {
  it("keeps only the last four digits", () => {
    expect(maskPhone("919876543210")).toBe("***3210");
  });

  it("never returns the full number, even for short input", () => {
    expect(maskPhone("1234")).toBe("***1234");
    expect(maskPhone("")).toBe("unknown");
    expect(maskPhone(null)).toBe("unknown");
  });
});

describe("classifySender — Q6 conservative default", () => {
  it("allows a resolved identity, as that user", () => {
    expect(classifySender({ userId: "user-1" })).toEqual({ kind: "allowed", userId: "user-1" });
  });

  it("ignores an unresolved sender WITHOUT replying", () => {
    // Q6 is still open. The verdict must be "ignore" — not a reply, not an
    // error. If this test starts failing because someone added a reply, that
    // is the founder's decision to make, not a refactor.
    const verdict = classifySender(null);
    expect(verdict).toEqual({ kind: "ignore", reason: "not-allowlisted" });
  });
});

describe("decideThread", () => {
  const now = new Date("2026-09-04T12:00:00Z");

  it("continues the pointed-at thread within the idle window", () => {
    expect(
      decideThread({
        activeThreadId: "thread-1",
        lastMessageAt: new Date(now.getTime() - 60_000),
        now,
        userRequestedNew: false,
      }),
    ).toEqual({ kind: "continue", threadId: "thread-1" });
  });

  it("starts a new thread when there is no pointer yet", () => {
    expect(
      decideThread({ activeThreadId: null, lastMessageAt: null, now, userRequestedNew: false }),
    ).toEqual({ kind: "new", reason: "no-thread" });
  });

  it("starts a new thread once the idle window has passed", () => {
    expect(
      decideThread({
        activeThreadId: "thread-1",
        lastMessageAt: new Date(now.getTime() - DEFAULT_THREAD_IDLE_MS - 1),
        now,
        userRequestedNew: false,
      }),
    ).toEqual({ kind: "new", reason: "idle" });
  });

  it("continues at exactly the idle boundary", () => {
    // Strictly greater-than, so a message landing on the boundary keeps its
    // context rather than losing it to a rounding accident.
    expect(
      decideThread({
        activeThreadId: "thread-1",
        lastMessageAt: new Date(now.getTime() - DEFAULT_THREAD_IDLE_MS),
        now,
        userRequestedNew: false,
      }),
    ).toEqual({ kind: "continue", threadId: "thread-1" });
  });

  it("continues a pointer that has no timestamp rather than discarding context", () => {
    expect(
      decideThread({ activeThreadId: "thread-1", lastMessageAt: null, now, userRequestedNew: false }),
    ).toEqual({ kind: "continue", threadId: "thread-1" });
  });

  it("an explicit request beats a live pointer", () => {
    expect(
      decideThread({
        activeThreadId: "thread-1",
        lastMessageAt: now,
        now,
        userRequestedNew: true,
      }),
    ).toEqual({ kind: "new", reason: "user-requested" });
  });

  it("honours an injected idle window", () => {
    expect(
      decideThread({
        activeThreadId: "thread-1",
        lastMessageAt: new Date(now.getTime() - 5_000),
        now,
        userRequestedNew: false,
        idleMs: 1_000,
      }),
    ).toEqual({ kind: "new", reason: "idle" });
  });
});

describe("parseDmCommand", () => {
  it("recognises the reset phrases, case- and punctuation-insensitively", () => {
    for (const t of ["new", "New", "/new", " RESET ", "start over", "Start Over.", "new chat"]) {
      expect(parseDmCommand(t)).toBe("new");
    }
  });

  it("recognises help", () => {
    expect(parseDmCommand("help")).toBe("help");
    expect(parseDmCommand("/help")).toBe("help");
  });

  it("does NOT swallow questions that merely contain a command word", () => {
    // The cost of a false positive is the user losing their conversation, so
    // matching is exact rather than fuzzy.
    for (const q of [
      "what's new in sales this week",
      "reset the target for HSR",
      "help me understand the drop in footfall",
      "new stores revenue",
    ]) {
      expect(parseDmCommand(q)).toBeNull();
    }
  });
});

// ── Photos: what the question is, and what gets echoed back ───────────────────

describe("composeImageQuestion", () => {
  const SEEN = "a shelf of biscuit packets, roughly a third full";

  it("takes a caption at its word and carries it verbatim", () => {
    const q = composeImageQuestion("is this shelf understocked?", SEEN);
    expect(q.startsWith("is this shelf understocked?")).toBe(true);
    expect(q).toContain(SEEN);
  });

  it("stands in an open question when there is no caption", () => {
    // Documented choice: a bare photo IS a question. Refusing it ("what would
    // you like to know?") would answer a question with a question on a channel
    // where every turn is a notification.
    for (const empty of [undefined, "", "   "]) {
      expect(composeImageQuestion(empty, SEEN).startsWith(IMPLICIT_IMAGE_QUESTION)).toBe(true);
    }
  });

  it("keeps the reading separable from the user's own words", () => {
    // The planner has to be able to tell what the user asked from what Munim
    // decided it was looking at; merging the two would let a misreading read
    // as the user's own claim.
    const q = composeImageQuestion("how much is this?", SEEN);
    expect(q).toContain(`[Attached photo — what can be seen in it: ${SEEN}]`);
  });

  it("makes a photo captioned with a command word still a photo", () => {
    // parseDmCommand matches the whole trimmed string exactly, so the appended
    // reading means an image can never be read as `new` or `hi`. Intended:
    // someone who attaches a picture to the word "new" is showing you
    // something, not resetting their conversation.
    for (const word of ["new", "hi", "help", "forget me"]) {
      expect(parseDmCommand(composeImageQuestion(word, SEEN))).toBeNull();
    }
  });
});

describe("seenEchoText", () => {
  it("echoes what Munim SAW, not what the user sent", () => {
    // The inversion of the audio echo: the photo is already on the user's
    // screen, so replaying it would be noise — Munim's reading of it is the
    // part they cannot see, and the part a wrong answer would otherwise hide.
    expect(seenEchoText("a price tag reading ₹450")).toBe("_Looking at: a price tag reading ₹450_");
  });

  it("truncates a dense reading so it cannot push the answer off the screen", () => {
    const long = `${"a row of identical cartons ".repeat(40)}end`;
    const echo = seenEchoText(long);
    expect(echo).toContain("…");
    expect(echo.length).toBeLessThan(450);
  });

  it("flattens newlines — the echo is one line", () => {
    expect(seenEchoText("first line\n\nsecond line")).toBe("_Looking at: first line second line_");
  });
});
