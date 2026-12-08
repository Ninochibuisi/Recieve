/**
 * The router watcher: Paid events followed to final depth, and held until a
 * second provider shows the same event in the same block.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { JsonRpc, PAID_TOPIC, RouterWatcher } from "../src/index.js";

const ROUTER = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const h = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const word = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, "0")}`;
const paid = (block: number, hash: string, amount: number) => ({
  address: ROUTER,
  topics: [PAID_TOPIC, h(0xabc), word("0x14dC79964da2C08b23698B3D3cc7Ca32193d9955"), word("0x976EA74026E726554dB657fA54763abd0C3a0aa9")],
  data: `0x${word("0xaf88d065e77c8cC2239327C5EDb3A432268e5831").slice(2)}${h(amount).slice(2)}${h(5).slice(2)}`,
  blockNumber: `0x${block.toString(16)}`,
  blockHash: hash,
  transactionHash: h(0x77),
  logIndex: "0x2",
});

function node(view: { head: number; hashes: Map<number, string>; logs: ReturnType<typeof paid>[] }) {
  const f = (async (_u: string, init: RequestInit) => {
    const req = JSON.parse(String(init.body));
    let result: unknown = null;
    if (req.method === "eth_blockNumber") result = `0x${view.head.toString(16)}`;
    if (req.method === "eth_getBlockByNumber") result = view.hashes.has(Number(BigInt(req.params[0]))) ? { hash: view.hashes.get(Number(BigInt(req.params[0]))) } : null;
    if (req.method === "eth_getTransactionReceipt") result = { status: "0x1" };
    if (req.method === "eth_getLogs") {
      const q = req.params[0];
      result = view.logs.filter((l) => (q.blockHash ? l.blockHash === q.blockHash : Number(BigInt(l.blockNumber)) >= Number(BigInt(q.fromBlock)) && Number(BigInt(l.blockNumber)) <= Number(BigInt(q.toBlock))));
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }));
  }) as unknown as typeof fetch;
  return new JsonRpc(["https://node.example"], { fetchImpl: f });
}

test("a router payment counts only when a second provider shows the same event; a different amount holds it", async () => {
  const hashes = new Map(Array.from({ length: 200 }, (_, i) => [i, h(0xb000 + i)] as const));
  const main = { head: 100, hashes, logs: [paid(95, h(0xb000 + 95), 1_000_000)] };
  const honest = { head: 100, hashes: new Map(hashes), logs: [...main.logs] };
  const liar = { head: 100, hashes: new Map(hashes), logs: [paid(95, h(0xb000 + 95), 999)] };
  const ok = new RouterWatcher(node(main), "arbitrum", ROUTER, { startWindow: 20, finalDepth: 10, witness: { rpc: node(honest), countAt: 5 } });
  const e = (await ok.poll())[0];
  assert.equal(e?.depth, 5);
  assert.equal(e?.merchantAmount, 1_000_000n);
  const held: string[] = [];
  const bad = new RouterWatcher(node(main), "arbitrum", ROUTER, { startWindow: 20, finalDepth: 10, witness: { rpc: node(liar), countAt: 5, held: (x) => void held.push(x.verdict) } });
  assert.equal((await bad.poll())[0]?.depth, 4);
  assert.deepEqual(held, ["disagrees"]);
  const none = new RouterWatcher(node(main), "arbitrum", ROUTER, { startWindow: 20, finalDepth: 10 });
  assert.equal((await none.poll())[0]?.depth, 5, "without a witness, as before");
});
