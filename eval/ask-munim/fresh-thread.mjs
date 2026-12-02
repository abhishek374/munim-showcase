/**
 * One conversation thread per eval question, never shared with another one.
 *
 * POST /api/conversation/threads normally hands back the account's ACTIVE
 * thread while it is still empty (no point in a second blank thread). That row
 * lives in the shared Postgres, so every harness logged in as the same
 * MUNIM_EVAL_EMAIL — other workers in this process AND other processes driving
 * other local api-servers — was handed the same blank thread, and their
 * questions interleaved in one conversation. 15-Sep: the threeway run's W/H
 * gap week-02 shared a thread; in the postfix run gate-05's planner read
 * alert-01's "₹70L" alert as part of its own question. A per-process Set can't
 * see another process, so `fresh: true` makes the server insert a new thread on
 * every call. A server that predates it doesn't echo `startedThreadFresh`; then
 * only the in-process check below protects the run, and we say so once.
 *
 * Shared by run-bank.mjs, run-latency.mjs and checks/run-active-context-decay-check.mjs.
 */
const handedOut = new Set();
let warnedStaleServer = false;

export async function newThread({ api, cookie, ctx = null }) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const r = await fetch(`${api}/api/conversation/threads`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ context: ctx, fresh: true }),
    });
    if (!r.ok) throw new Error(`threads ${r.status}: ${await r.text()}`);
    const json = await r.json();
    const id = json.startedThreadId;
    if (!id) throw new Error("threads: response carried no startedThreadId");
    if (!json.startedThreadFresh && !warnedStaleServer) {
      warnedStaleServer = true;
      console.warn(
        `WARNING ${api} predates fresh threads (no startedThreadFresh): another harness on the same account can still be handed this run's thread — run one stream at a time against it`,
      );
    }
    if (!handedOut.has(id)) {
      handedOut.add(id);
      return id;
    }
    if (json.startedThreadFresh) throw new Error(`threads: ${id} handed out twice despite fresh:true`);
    // Old server, same blank thread again — wait for the other worker's question to persist.
    await new Promise((resolve) => setTimeout(resolve, 750 * (attempt + 1)));
  }
  throw new Error("threads: could not obtain a fresh thread (the active thread kept being reused)");
}
