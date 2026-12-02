/**
 * fetch() for eval clients whose calls can outlive five minutes.
 *
 * Node's built-in fetch (undici) has headersTimeout and bodyTimeout of 300 s,
 * so an /api/ask slower than that fails at ~303 s with "TypeError: fetch
 * failed" (cause UND_ERR_HEADERS_TIMEOUT) whatever AbortSignal the caller
 * passed. 15-Sep: gate-10 on the workflow engine under GEMINI_SERVICE_TIER=flex
 * ended early that way while the server was still working. The fix would be a
 * dispatcher with longer timeouts, but `undici` is not resolvable from the repo
 * root and the pnpm-store copy (8.x) is not the one Node bundles (7.x), so this
 * is a plain node:http request instead: no header or body deadline of its own —
 * the caller's `signal` is the only timeout.
 *
 * Covers the subset the eval scripts use: method, headers, string body, signal;
 * the response has ok, status, headers.get(), text(), json(). Failures mirror
 * fetch — a TypeError("fetch failed") whose `cause` carries the socket error
 * code, or the signal's reason (TimeoutError) when the caller aborted.
 *
 * Use as `import { longFetch as fetch } from "./long-fetch.mjs"` so the call
 * sites stay ordinary fetch calls.
 */
import http from "node:http";
import https from "node:https";

export function longFetch(url, { method = "GET", headers = {}, body = null, signal } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(signal?.aborted ? signal.reason : new TypeError("fetch failed", { cause: err }));
    };
    const u = new URL(url);
    const reqHeaders = { ...headers };
    if (body != null && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === "content-length")) {
      reqHeaders["content-length"] = Buffer.byteLength(body);
    }
    const req = (u.protocol === "https:" ? https : http).request(u, { method, headers: reqHeaders, signal }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("error", fail);
      res.on("close", () => { if (!res.complete) fail(Object.assign(new Error("response closed before it completed"), { code: "ECONNRESET" })); });
      res.on("end", () => {
        if (settled) return;
        settled = true;
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          headers: {
            get(name) {
              const v = res.headers[name.toLowerCase()];
              return v == null ? null : Array.isArray(v) ? v.join(", ") : String(v);
            },
          },
          text: async () => text,
          json: async () => JSON.parse(text),
        });
      });
    });
    req.on("error", fail);
    if (body != null) req.write(body);
    req.end();
  });
}

/** One line for endedEarly: the message plus the underlying code, so a client-side header timeout reads differently from a server crash. */
export function describeError(err) {
  const msg = String(err?.message ?? err);
  const code = err?.cause?.code ?? (typeof err?.code === "string" ? err.code : null);
  return code ? `${msg} (${code})` : msg;
}
