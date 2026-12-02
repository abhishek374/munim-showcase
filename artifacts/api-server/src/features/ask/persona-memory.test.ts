/**
 * The I/O half of durable memory, with every dependency injected: proves the
 * call-count contract the founder set. A closed thread makes at most ONE
 * extraction call; a trivial one makes none; re-folding an already-folded
 * thread makes none; and the merge is read-merge-write against the stored
 * persona, not a rebuild.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@workspace/integrations-gemini-ai", () => ({ ai: { models: { generateContent: vi.fn() } } }));
vi.mock("../../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const { foldThreadIntoUserMemory, loadDurableMemoryBlock } = await import("./persona-memory.js");
const { emptyPersona } = await import("./persona-memory-core.js");
import type { PersonaMemoryDeps } from "./persona-memory.js";
import type { UserPersona } from "./persona-memory-core.js";

const user = (text: string) => ({ role: "user", text, answer: null });
const munim = (text: string) => ({ role: "munim", text, answer: { answer: text } });

function harness(over: {
  thread?: Partial<{ id: string; summary: string | null; summarizedMessageCount: number; memoryFoldedMessageCount: number; contextLabel: string | null }> | null;
  messages?: { role: string; text: string; answer: unknown }[];
  stored?: UserPersona | null;
  extractResult?: unknown;
} = {}) {
  const thread =
    over.thread === null
      ? undefined
      : { id: "t1", summary: null, summarizedMessageCount: 0, memoryFoldedMessageCount: 0, contextLabel: null, ...over.thread };
  const messages = over.messages ?? [user("how is HSR doing"), munim("₹1.2L"), user("and last week"), munim("₹1.1L")];
  const stored = over.stored === undefined ? null : over.stored;

  const deps = {
    getOwnedThread: vi.fn(async () => thread),
    getMessages: vi.fn(async () => messages),
    getUserMemory: vi.fn(async () => (stored ? { persona: stored } : null)),
    saveUserMemory: vi.fn(async () => undefined),
    markThreadMemoryFolded: vi.fn(async () => undefined),
    extract: vi.fn(async () =>
      "extractResult" in over
        ? (over.extractResult as never)
        : { role: "HSR Layout store manager", focusStores: ["HSR Layout"], focusTopics: ["revenue"], preferences: [], notes: [], intent: "was checking HSR revenue" },
    ),
    now: () => new Date("2026-09-05T10:00:00.000Z"),
  } satisfies PersonaMemoryDeps;
  return deps;
}

describe("foldThreadIntoUserMemory", () => {
  it("a real closed thread: exactly one extraction call, merged write, thread marked", async () => {
    const deps = harness();
    const outcome = await foldThreadIntoUserMemory("u1", "t1", deps);

    expect(outcome).toEqual({ kind: "folded", intent: "was checking HSR revenue" });
    expect(deps.extract).toHaveBeenCalledTimes(1);
    // The extraction saw the digest of THIS thread, not raw everything.
    const [, digest] = deps.extract.mock.calls[0] as unknown as [UserPersona, string];
    expect(digest).toContain("User: how is HSR doing");
    expect(deps.saveUserMemory).toHaveBeenCalledTimes(1);
    const [, persona, counted] = deps.saveUserMemory.mock.calls[0] as unknown as [string, UserPersona, boolean];
    expect(persona.focusStores).toEqual(["HSR Layout"]);
    expect(persona.recentIntents[0]!.intent).toBe("was checking HSR revenue");
    expect(counted).toBe(true);
    expect(deps.markThreadMemoryFolded).toHaveBeenCalledWith("t1", 4);
  });

  it("a trivial thread (one exchange) makes ZERO extraction calls and writes nothing", async () => {
    const deps = harness({ messages: [user("hi there, revenue?"), munim("₹4.2L")] });
    const outcome = await foldThreadIntoUserMemory("u1", "t1", deps);
    expect(outcome).toEqual({ kind: "skipped", reason: "trivial" });
    expect(deps.extract).not.toHaveBeenCalled();
    expect(deps.saveUserMemory).not.toHaveBeenCalled();
    expect(deps.markThreadMemoryFolded).not.toHaveBeenCalled();
  });

  it("a thread that is not the user's is skipped without reading messages", async () => {
    const deps = harness({ thread: null });
    expect(await foldThreadIntoUserMemory("u1", "t-other", deps)).toEqual({ kind: "skipped", reason: "no-thread" });
    expect(deps.getMessages).not.toHaveBeenCalled();
    expect(deps.extract).not.toHaveBeenCalled();
  });

  it("is idempotent per thread: an already-folded thread costs no call the second time", async () => {
    const deps = harness({ thread: { memoryFoldedMessageCount: 4 } });
    expect(await foldThreadIntoUserMemory("u1", "t1", deps)).toEqual({ kind: "skipped", reason: "trivial" });
    expect(deps.extract).not.toHaveBeenCalled();
  });

  it("MERGES against the stored persona: the existing persona reaches the call and survives the write", async () => {
    const stored: UserPersona = {
      role: "founder",
      focusStores: ["Koramangala"],
      focusTopics: ["dead stock"],
      preferences: ["weekly"],
      notes: [],
      recentIntents: [{ at: "2026-09-01T00:00:00.000Z", intent: "older" }],
    };
    const deps = harness({
      stored,
      extractResult: { focusStores: ["Koramangala", "HSR Layout"], intent: "newer" },
    });
    await foldThreadIntoUserMemory("u1", "t1", deps);

    const [existingSeen] = deps.extract.mock.calls[0] as unknown as [UserPersona, string];
    expect(existingSeen.focusStores).toEqual(["Koramangala"]);

    const [, persona] = deps.saveUserMemory.mock.calls[0] as unknown as [string, UserPersona];
    expect(persona.role).toBe("founder"); // model omitted it → kept
    expect(persona.focusStores).toEqual(["Koramangala", "HSR Layout"]);
    expect(persona.focusTopics).toEqual(["dead stock"]); // omitted → kept
    expect(persona.recentIntents.map((i) => i.intent)).toEqual(["newer", "older"]);
  });

  it("feeds the rolling summary rather than the whole thread when one exists", async () => {
    const messages = Array.from({ length: 14 }, (_, i) => (i % 2 ? munim(`a${i}`) : user(`q${i}`)));
    const deps = harness({ thread: { summary: "They kept asking about HSR.", summarizedMessageCount: 8 }, messages });
    await foldThreadIntoUserMemory("u1", "t1", deps);
    const [, digest] = deps.extract.mock.calls[0] as unknown as [UserPersona, string];
    expect(digest).toContain("They kept asking about HSR.");
    expect(digest).not.toContain("User: q0");
    expect(digest).toContain("User: q8");
  });

  it("an unusable model output writes nothing and leaves the thread unmarked (retryable)", async () => {
    const deps = harness({ extractResult: null });
    expect(await foldThreadIntoUserMemory("u1", "t1", deps)).toEqual({ kind: "skipped", reason: "extraction-failed" });
    expect(deps.saveUserMemory).not.toHaveBeenCalled();
    expect(deps.markThreadMemoryFolded).not.toHaveBeenCalled();
  });

  it("never throws", async () => {
    const deps = harness();
    deps.getMessages = vi.fn(async () => {
      throw new Error("statement timeout");
    });
    const outcome = await foldThreadIntoUserMemory("u1", "t1", deps);
    expect(outcome.kind).toBe("failed");
  });
});

describe("loadDurableMemoryBlock", () => {
  it("renders the stored persona, and is undefined for no user / no memory / a failure", async () => {
    const withMemory = await loadDurableMemoryBlock("u1", {
      getUserMemory: async () => ({ persona: { ...emptyPersona(), focusStores: ["HSR Layout"] } }),
    });
    expect(withMemory).toContain("HSR Layout");
    expect(await loadDurableMemoryBlock(undefined, { getUserMemory: async () => null })).toBeUndefined();
    expect(await loadDurableMemoryBlock("u1", { getUserMemory: async () => null })).toBeUndefined();
    expect(
      await loadDurableMemoryBlock("u1", {
        getUserMemory: async () => {
          throw new Error("db down");
        },
      }),
    ).toBeUndefined();
  });
});
