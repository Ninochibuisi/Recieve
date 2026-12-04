import assert from "node:assert/strict";
import { test } from "node:test";
import { ChainWatcher, JsonRpc, TRANSFER_TOPIC, scanTransfers } from "../src/index.js";

const TOKEN = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
const OURS = "0x976EA74026E726554dB657fA54763abd0C3a0aa9";
const THEIRS = "0x14dC79964da2C08b23698B3D3cc7Ca32193d9955";
const pad = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, "0")}`;
const h = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const log = (to: string, tx: number) => ({ address: TOKEN, topics: [TRANSFER_TOPIC, pad(THEIRS), pad(to)], data: h(5_000_000), blockNumber: "0x64", blockHash: h(0xb10c), transactionHash: h(tx), logIndex: "0x0" });

function recordingNode(seen: string[]): JsonRpc {
  const f = (async (_u: string, init: RequestInit) => {
    const req = JSON.parse(String(init.body));
    seen.push(JSON.stringify(req.params));
    const results: Record<string, unknown> = {
      eth_blockNumber: "0x70",
      eth_getLogs: req.method !== "eth_getLogs" ? null : [log(OURS, 1), log(THEIRS, 2), log(THEIRS, 3)].filter((l) => !req.params[0].topics[2] || req.params[0].topics[2].includes(l.topics[2])),
      eth_getBlockByNumber: { hash: h(0xb10c) },
      eth_getBlockReceipts: [1, 2, 3].map((i) => ({ transactionHash: h(i), status: "0x1" })),
      eth_getTransactionReceipt: { status: "0x1" },
    };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: results[req.method] }));
  }) as unknown as typeof fetch;
  return new JsonRpc(["https://node.example"], { fetchImpl: f });
}

test("a private scan never tells the node which addresses or transactions are ours", async () => {
  const seen: string[] = [];
  const { transfers } = await scanTransfers(recordingNode(seen), "arbitrum", { tokens: [TOKEN], to: [OURS], fromBlock: 90, private: true });
  assert.equal(transfers.length, 1);
  assert.equal(transfers[0]?.to, OURS);
  assert.ok(transfers[0]?.succeeded && transfers[0]?.canonical);
  const wire = seen.join("\n").toLowerCase();
  assert.ok(!wire.includes(OURS.slice(2).toLowerCase()), "our address was sent to the node");
  assert.ok(!wire.includes(h(1).slice(2)), "our transaction was singled out to the node");
});

test("a normal scan asks the node by address (fast, but the node learns them)", async () => {
  const seen: string[] = [];
  const { transfers } = await scanTransfers(recordingNode(seen), "arbitrum", { tokens: [TOKEN], to: [OURS], fromBlock: 90 });
  assert.equal(transfers.length, 1);
  assert.ok(seen.join("\n").toLowerCase().includes(OURS.slice(2).toLowerCase()));
});

test("a private scan needs a token list", async () => {
  await assert.rejects(scanTransfers(recordingNode([]), "arbitrum", { to: [OURS], fromBlock: 90, private: true }), /token list/);
});

/* ---------- the continuous watcher ---------- */

function movingChain() {
  const state = { head: 100, hashes: new Map<number, string>(), logs: [] as ReturnType<typeof log>[], seen: [] as string[], tooBigAbove: Infinity };
  for (let i = 0; i <= 400; i++) state.hashes.set(i, h(0xb000 + i));
  const f = (async (_u: string, init: RequestInit) => {
    const req = JSON.parse(String(init.body));
    state.seen.push(`${req.method} ${JSON.stringify(req.params)}`);
    let result: unknown = null;
    if (req.method === "eth_blockNumber") result = `0x${state.head.toString(16)}`;
    if (req.method === "eth_getBlockByNumber") result = { hash: state.hashes.get(Number(BigInt(req.params[0]))) };
    if (req.method === "eth_getBlockReceipts") result = state.logs.filter((l) => l.blockNumber === req.params[0]).map((l) => ({ transactionHash: l.transactionHash, status: "0x1" }));
    if (req.method === "eth_getLogs") {
      const a = Number(BigInt(req.params[0].fromBlock));
      const b = Number(BigInt(req.params[0].toBlock));
      if (b - a > state.tooBigAbove) return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32005, message: "query returned more than 10000 results" } }));
      result = state.logs.filter((l) => Number(BigInt(l.blockNumber)) >= a && Number(BigInt(l.blockNumber)) <= b);
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }));
  }) as unknown as typeof fetch;
  const at = (n: number, to: string, tx: number) => ({ ...log(to, tx), blockNumber: `0x${n.toString(16)}`, blockHash: state.hashes.get(n) as string });
  return { state, at, rpc: new JsonRpc(["https://node.example"], { fetchImpl: f }) };
}

test("the watcher reads each block once, follows depth until final, then lets go", async () => {
  const c = movingChain();
  c.state.logs.push(c.at(95, OURS, 1), c.at(96, THEIRS, 2));
  const w = new ChainWatcher(c.rpc, "arbitrum", { tokens: [TOKEN], private: true, startWindow: 20, finalDepth: 10 });
  let got = await w.poll([OURS]);
  assert.equal(got.length, 1);
  assert.equal(got[0]?.depth, 5);
  c.state.head = 103;
  const before = c.state.seen.filter((x) => x.startsWith("eth_getLogs")).length;
  got = await w.poll([OURS]);
  assert.equal(got[0]?.depth, 8);
  const logCalls = c.state.seen.filter((x) => x.startsWith("eth_getLogs")).slice(before);
  assert.ok(logCalls.every((x) => x.includes('"fromBlock":"0x63"')), "only new blocks are read");
  c.state.head = 110;
  got = await w.poll([OURS]);
  assert.equal(got[0]?.depth, 15);
  c.state.head = 111;
  assert.equal((await w.poll([OURS])).length, 0, "final transfers are not reported again");
  assert.ok(!c.state.seen.join("\n").toLowerCase().includes(OURS.slice(2).toLowerCase()));
});

test("a reorg is reported and the replaced block is read again", async () => {
  const c = movingChain();
  c.state.logs.push(c.at(95, OURS, 1));
  const w = new ChainWatcher(c.rpc, "arbitrum", { tokens: [TOKEN], private: true, startWindow: 20, finalDepth: 50 });
  assert.equal((await w.poll([OURS]))[0]?.canonical, true);
  // block 95 is replaced; the payment lands again in the new block 95
  c.state.hashes.set(95, h(0xdead));
  c.state.logs = [c.at(95, OURS, 7)];
  c.state.head = 102;
  const got = await w.poll([OURS]);
  const old = got.find((t) => t.txHash === h(1));
  assert.equal(old?.canonical, false);
  const again = await w.poll([OURS]);
  assert.ok(again.some((t) => t.txHash === h(7) && t.canonical));
});

test("a range too busy for the node is split until it fits", async () => {
  const c = movingChain();
  c.state.logs.push(c.at(60, OURS, 1), c.at(97, OURS, 2));
  c.state.tooBigAbove = 7;
  const w = new ChainWatcher(c.rpc, "arbitrum", { tokens: [TOKEN], private: true, startWindow: 60, finalDepth: 500 });
  assert.equal((await w.poll([OURS])).length, 2);
});

test("after a restart the watcher carries on from its saved place, so a payment made while it was down is found", async () => {
  const c = movingChain();
  const first = new ChainWatcher(c.rpc, "arbitrum", { tokens: [TOKEN], private: true, startWindow: 20, finalDepth: 10 });
  await first.poll([OURS]);
  const saved = first.position as number;
  assert.equal(saved, 98);
  // Down for 300 blocks; paid in the middle of it.
  c.state.logs.push(c.at(200, OURS, 7));
  c.state.head = 400;
  const fresh = new ChainWatcher(c.rpc, "arbitrum", { tokens: [TOKEN], private: true, startWindow: 20, finalDepth: 10 });
  assert.equal((await fresh.poll([OURS])).length, 0, "without the saved place, it is missed");
  const resumed = new ChainWatcher(c.rpc, "arbitrum", { tokens: [TOKEN], private: true, startWindow: 20, finalDepth: 10 });
  resumed.resume(saved);
  const got = await resumed.poll([OURS]);
  assert.equal(got.length, 1);
  assert.equal(got[0]?.blockNumber, 200);
});
