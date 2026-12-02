/**
 * GEMINI_API_KEY_DEMO: a visitor-demo guest's Gemini calls go out on the demo
 * client (its own Google Cloud project), every other request on the main one,
 * and with no demo client every call stays on the main key. The SDK calls are
 * mocks: no network, no key.
 */
import { describe, expect, it, vi } from "vitest";
import { demoKeyInUse, installGeminiPolicy } from "@workspace/integrations-gemini-ai/policy";
// Installs the app's resolver: "demo" inside runAsDemoGuest, else none.
import { runAsDemoGuest } from "./demo-guest-scope.js";

const silent = () => {};
const req = { model: "gemini-3.6-flash", contents: "q" };

function clients() {
  const fn = (text: string) => vi.fn(async (_req: unknown) => ({ text }));
  const main = { generateContent: fn("main"), generateContentStream: fn("main-stream") };
  const demo = { generateContent: fn("demo"), generateContentStream: fn("demo-stream") };
  return { main, demo };
}

describe("GEMINI_API_KEY_DEMO", () => {
  it("without a demo client, a guest's call stays on the main key", async () => {
    const { main } = clients();
    installGeminiPolicy(main, { chain: [] }, silent, { always: true });
    const out = await runAsDemoGuest({ vid: "v1" }, () => main.generateContent(req as never));
    expect(out).toEqual({ text: "main" });
  });

  it("a guest's calls go out on the demo client; any other request on the main one", async () => {
    const { main, demo } = clients();
    const mainGen = main.generateContent;
    const mainStream = main.generateContentStream;
    installGeminiPolicy(main, { chain: [] }, silent, { always: true, demo });

    expect(await runAsDemoGuest({ vid: "v1" }, () => main.generateContent(req as never))).toEqual({ text: "demo" });
    expect(await runAsDemoGuest({ vid: "v1" }, () => main.generateContentStream(req as never))).toEqual({ text: "demo-stream" });
    expect(runAsDemoGuest({ vid: "v1" }, () => demoKeyInUse())).toBe(true);

    expect(await main.generateContent(req as never)).toEqual({ text: "main" });
    expect(demoKeyInUse()).toBe(false);

    expect(demo.generateContent).toHaveBeenCalledTimes(1);
    expect(demo.generateContentStream).toHaveBeenCalledTimes(1);
    expect(mainGen).toHaveBeenCalledTimes(1);
    expect(mainStream).not.toHaveBeenCalled();
  });

  it("the guest scope carries through awaits (the whole Ask request)", async () => {
    const { main, demo } = clients();
    installGeminiPolicy(main, { chain: [] }, silent, { always: true, demo });
    const out = await runAsDemoGuest({ vid: "v2" }, async () => {
      await new Promise((r) => setTimeout(r, 1));
      return main.generateContent(req as never);
    });
    expect(out).toEqual({ text: "demo" });
  });
});
