/**
 * A small relay between the local chain and the live network, for the
 * rehearsal only. Public endpoints refuse or stall under load and the local
 * chain stops for good on the first refusal, so this one retries, takes
 * turns between endpoints, gives up on a stalled request after a while, and
 * keeps every answer about the pinned block on disk so the next run asks
 * for nothing it already has.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";

type Rpc = { jsonrpc: string; id: unknown; method: string; params?: unknown[] };

export function startUpstream(opts: { port: number; urls: string[]; cacheFile: string; logFile?: string }) {
  const note = (line: string) => opts.logFile && appendFileSync(opts.logFile, `${new Date().toISOString()} ${line}\n`);
  const cache = new Map<string, unknown>(existsSync(opts.cacheFile) ? (JSON.parse(readFileSync(opts.cacheFile, "utf8")) as [string, unknown][]) : []);
  let dirty = false;
  const saver = setInterval(() => {
    if (!dirty) return;
    dirty = false;
    writeFileSync(opts.cacheFile, JSON.stringify([...cache]));
  }, 5_000);
  let turn = 0;

  // Answers that can change ("latest", pending) are never kept.
  const keyOf = (r: Rpc) => (JSON.stringify(r.params ?? []).match(/"(latest|pending|safe|finalized)"/) || r.method === "eth_blockNumber" ? null : `${r.method}:${JSON.stringify(r.params ?? [])}`);

  async function one(r: Rpc): Promise<unknown> {
    const key = keyOf(r);
    if (key && cache.has(key)) return { jsonrpc: "2.0", id: r.id, result: cache.get(key) };
    let last = "";
    for (let attempt = 0; attempt < 12; attempt++) {
      const url = opts.urls[turn++ % opts.urls.length] as string;
      const t0 = Date.now();
      try {
        const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...r, id: 1 }), signal: AbortSignal.timeout(15_000) });
        if (res.status !== 200) throw new Error(`status ${res.status}`);
        const j = (await res.json()) as { result?: unknown; error?: unknown };
        // An answer with an error about the request itself is a real answer; pass it on.
        if (j.error !== undefined && JSON.stringify(j.error).match(/rate|limit|too many|capacity|timeout/i)) throw new Error(JSON.stringify(j.error));
        note(`${r.method} ${JSON.stringify(r.params ?? []).slice(0, 120)} ${Date.now() - t0}ms${j.error !== undefined ? ` error ${JSON.stringify(j.error).slice(0, 120)}` : ""}`);
        if (key && j.error === undefined) {
          cache.set(key, j.result);
          dirty = true;
        }
        return { jsonrpc: "2.0", id: r.id, ...(j.error !== undefined ? { error: j.error } : { result: j.result }) };
      } catch (err) {
        last = (err as Error).message;
        note(`${r.method} ${JSON.stringify(r.params ?? []).slice(0, 120)} FAILED after ${Date.now() - t0}ms: ${last.slice(0, 160)}`);
        await new Promise((ok) => setTimeout(ok, Math.min(8_000, 250 * 2 ** attempt)));
      }
    }
    return { jsonrpc: "2.0", id: r.id, error: { code: -32000, message: `live network unreachable: ${last}` } };
  }

  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      const body = JSON.parse(raw) as Rpc | Rpc[];
      const out = Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
    });
  });
  server.listen(opts.port, "127.0.0.1");
  return {
    url: `http://127.0.0.1:${opts.port}`,
    close: () => {
      clearInterval(saver);
      writeFileSync(opts.cacheFile, JSON.stringify([...cache]));
      server.close();
    },
  };
}
