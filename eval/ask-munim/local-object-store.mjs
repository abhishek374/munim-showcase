/**
 * A stand-in for object storage, for eval runs on a machine that has none.
 *
 * Ask loads an attachment with `objectFile(objectPath).download()` — an S3
 * GetObject against S3_ENDPOINT. A worktree has no storage credentials (on
 * purpose), so `run-direct.mts` starts this on a loopback port and points
 * S3_ENDPOINT at it. Everything after the download is the real code: the
 * sheet parser, the attachment fence, the upload registration on the data
 * service, the planner block.
 *
 * Loopback-only. Serves the files it was given, read-only, and keeps in memory
 * what Ask itself writes under ask-upload-tables/ (the parsed sheet a
 * data-service machine loads when it does not hold the table). Answers both
 * addressing styles the SDK may choose: /<bucket>/<key> and <bucket>.<host>/<key>.
 */
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

export const EVAL_BUCKET = "munim-eval";

/** files: { "<key>": "<absolute path on disk>" } → { endpoint, requests, close } */
export async function startLocalObjectStore(files) {
  const requests = [];
  const written = new Map();
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://local");
    let key = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
    if (key.startsWith(`${EVAL_BUCKET}/`)) key = key.slice(EVAL_BUCKET.length + 1);
    requests.push({ method: req.method, key });
    if (req.method === "PUT" && key.includes("ask-upload-tables/")) {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        written.set(key, Buffer.concat(chunks));
        res.writeHead(200, { etag: `"${createHash("md5").update(written.get(key)).digest("hex")}"` });
        res.end();
      });
      return;
    }
    const path = files[key];
    if ((!path && !written.has(key)) || (req.method !== "GET" && req.method !== "HEAD")) {
      res.writeHead(path ? 405 : 404, { "content-type": "application/xml" });
      res.end(`<?xml version="1.0"?><Error><Code>${path ? "MethodNotAllowed" : "NoSuchKey"}</Code><Key>${key}</Key></Error>`);
      return;
    }
    const body = written.get(key) ?? readFileSync(path);
    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": String(body.length),
      etag: `"${createHash("md5").update(body).digest("hex")}"`,
    });
    res.end(req.method === "HEAD" ? undefined : body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    endpoint: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
