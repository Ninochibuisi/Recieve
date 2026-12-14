/**
 * Serves the local copy of Arbitrum over HTTP without the console node's
 * per-call tracing, which keeps a full trace of every call in memory.
 * Run with `hardhat run serve.cjs`; the port comes from FORK_PORT.
 */
const http = require("node:http");
const hre = require("hardhat");

const port = Number(process.env.FORK_PORT || 8645);
const provider = hre.network.provider;

const fs = require("node:fs");
const trace = process.env.FORK_TRACE;
async function one(req) {
  const before = process.memoryUsage().rss;
  const t0 = Date.now();
  if (trace) setTimeout(() => {}, 0);
  try {
    const params = req.params || [];
    // A read with no gas limit may use the whole block. A price quote on a thin pool then walks thousands of
    // price steps, each read from the live network, and takes minutes and gigabytes. Real quotes need far less.
    if (req.method === "eth_call" && params[0] && params[0].gas === undefined) params[0] = { ...params[0], gas: "0x2dc6c0" };
    let result;
    if (req.method === "eth_getBlockReceipts") {
      // Production nodes answer this in one call; the local chain needs one call per transaction.
      const block = await provider.request({ method: "eth_getBlockByNumber", params: [params[0], false] });
      result = block ? await Promise.all(block.transactions.map((h) => provider.request({ method: "eth_getTransactionReceipt", params: [h] }))) : null;
    } else result = await provider.request({ method: req.method, params });
    if (trace) fs.appendFileSync(trace, `${req.method} ${Date.now() - t0}ms +${Math.round((process.memoryUsage().rss - before) / 1e6)}MB rss ${Math.round(process.memoryUsage().rss / 1e6)}MB ${JSON.stringify(req.params || []).slice(0, 400)}\n`);
    return { jsonrpc: "2.0", id: req.id, result: result === undefined ? null : result };
  } catch (err) {
    return { jsonrpc: "2.0", id: req.id, error: { code: err.code || -32000, message: err.message, data: err.data } };
  }
}

http
  .createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        res.writeHead(400).end();
        return;
      }
      const out = Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out, (_k, v) => (typeof v === "bigint" ? `0x${v.toString(16)}` : v)));
    });
  })
  .listen(port, "127.0.0.1", () => console.log(`local chain on ${port}`));

// Keep the script alive.
setInterval(() => {}, 1 << 30);
