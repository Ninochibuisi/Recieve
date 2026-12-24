import assert from "node:assert/strict";
import { test } from "node:test";
import { NATIVE } from "@recievr/core";
import { JsonRpc, NativeWatcher } from "../src/index.js";

const OURS = "0x976EA74026E726554dB657fA54763abd0C3a0aa9";
const PAYER = "0x14dC79964da2C08b23698B3D3cc7Ca32193d9955";
const EXCHANGE = "0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f";
const CONTRACT = "0xa0Ee7A142d267C1f36714E4a8F75612F20a79720";
const h = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const hex = (n: bigint | number) => `0x${n.toString(16)}`;
const ETH = 10n ** 18n;

type Tx = { hash: string; from: string; to: string; value: bigint; status?: "0x1" | "0x0"; inner?: { from: string; to: string; value: bigint; error?: string }[] };

/** A small chain: blocks with transactions, balances from them, and a tracer. */
class Chain {
  head = 100;
  blocks = new Map<number, Tx[]>();
  hashes = new Map<number, string>();
  canTrace = true;
  reads: string[] = [];
  hash(n: number) {
    return this.hashes.get(n) ?? h(0xb000 + n);
  }
  balance(addr: string, at: number): bigint {
    let b = 0n;
    for (const [n, txs] of this.blocks) {
      if (n > at) continue;
      for (const t of txs) {
        if (t.status === "0x0") continue;
        if (t.to.toLowerCase() === addr.toLowerCase()) b += t.value;
        if (t.from.toLowerCase() === addr.toLowerCase()) b -= t.value;
        for (const i of t.inner ?? []) if (!i.error && i.to.toLowerCase() === addr.toLowerCase()) b += i.value;
      }
    }
    return b;
  }
  rpc(): JsonRpc {
    const f = (async (_u: string, init: RequestInit) => {
      const req = JSON.parse(String(init.body)) as { id: number; method: string; params: unknown[] };
      this.reads.push(req.method);
      const p = req.params;
      const n = typeof p[0] === "string" && p[0].startsWith("0x") && p[0].length < 20 ? Number(BigInt(p[0])) : NaN;
      let result: unknown = null;
      switch (req.method) {
        case "eth_blockNumber":
          result = hex(this.head);
          break;
        case "eth_getBalance":
          result = hex(this.balance(p[0] as string, Number(BigInt(p[1] as string))));
          break;
        case "eth_getBlockByNumber":
          result = n > this.head ? null : { hash: this.hash(n), number: hex(n), transactions: (this.blocks.get(n) ?? []).map((t, i) => ({ hash: t.hash, from: t.from, to: t.to, value: hex(t.value), transactionIndex: hex(i) })) };
          break;
        case "eth_getTransactionReceipt": {
          const t = [...this.blocks.values()].flat().find((x) => x.hash === p[0]);
          result = t ? { status: t.status ?? "0x1" } : null;
          break;
        }
        case "debug_traceBlockByNumber":
          if (!this.canTrace) return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "method not found" } }));
          result = (this.blocks.get(n) ?? []).map((t) => ({ txHash: t.hash, result: { type: "CALL", from: t.from, to: t.to, value: hex(t.value), calls: (t.inner ?? []).map((i) => ({ type: "CALL", from: i.from, to: i.to, value: hex(i.value), ...(i.error ? { error: i.error } : {}) })) } }));
          break;
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }));
    }) as unknown as typeof fetch;
    return new JsonRpc(["https://node.example"], { fetchImpl: f });
  }
}

const watcher = (c: Chain, witness?: Chain) =>
  new NativeWatcher(c.rpc(), "ethereum", { startWindow: 30, finalDepth: 24, ...(witness ? { witness: { rpc: witness.rpc(), countAt: 12 } } : {}) });

test("a plain payment in the network's own coin is found, with its sender, and followed until final", async () => {
  const c = new Chain();
  const w = watcher(c);
  assert.deepEqual(await w.poll([OURS]), [], "nothing yet");
  c.blocks.set(101, [{ hash: h(1), from: PAYER, to: OURS, value: ETH / 10n }]);
  c.blocks.set(102, [{ hash: h(2), from: PAYER, to: CONTRACT, value: ETH }]);
  c.head = 104;
  const [t] = await w.poll([OURS]);
  assert.ok(t);
  assert.equal(t.token, NATIVE);
  assert.equal(t.amount, ETH / 10n);
  assert.equal(t.txHash, h(1));
  assert.deepEqual(t.senders, [PAYER]);
  assert.equal(t.depth, 3);
  assert.equal(t.canonical, true);
  c.head = 101 + 30;
  const [later] = await w.poll([OURS]);
  assert.equal(later?.depth, 30);
  assert.deepEqual(await w.poll([OURS]), [], "final: no longer reported");
});

test("a payment made from inside a contract is found by tracing the block, its sender and origin both kept", async () => {
  const c = new Chain();
  const w = watcher(c);
  await w.poll([OURS]);
  c.blocks.set(103, [{ hash: h(3), from: EXCHANGE, to: CONTRACT, value: 0n, inner: [{ from: CONTRACT, to: OURS, value: 5n * ETH / 100n }, { from: CONTRACT, to: OURS, value: 1n, error: "reverted" }] }]);
  c.head = 106;
  const out = await w.poll([OURS]);
  assert.equal(out.length, 1);
  assert.equal(out[0]?.amount, 5n * ETH / 100n, "a reverted inner call moved nothing");
  assert.deepEqual(out[0]?.senders, [EXCHANGE, CONTRACT]);
});

test("money whose sender can't be found is still reported, with no sender, so it's held rather than lost", async () => {
  const c = new Chain();
  c.canTrace = false;
  const w = watcher(c);
  await w.poll([OURS]);
  c.blocks.set(102, [{ hash: h(4), from: EXCHANGE, to: CONTRACT, value: 0n, inner: [{ from: CONTRACT, to: OURS, value: ETH }] }]);
  c.head = 105;
  const [t] = await w.poll([OURS]);
  assert.equal(t?.amount, ETH);
  assert.deepEqual(t?.senders, []);
  assert.match(t?.txHash ?? "", /^0x[0-9a-f]{64}$/);
});

test("several payments in one range are each found; our own forward out is not a payment", async () => {
  const c = new Chain();
  const w = watcher(c);
  await w.poll([OURS]);
  c.blocks.set(101, [{ hash: h(5), from: PAYER, to: OURS, value: ETH }]);
  c.blocks.set(104, [{ hash: h(6), from: OURS, to: CONTRACT, value: ETH }]);
  c.blocks.set(107, [{ hash: h(7), from: EXCHANGE, to: OURS, value: 2n * ETH }]);
  c.head = 110;
  const out = await w.poll([OURS]);
  assert.deepEqual(out.map((t) => [t.txHash, t.amount]), [[h(5), ETH], [h(7), 2n * ETH]]);
});

test("a failed transaction to the address moves nothing and is not reported", async () => {
  const c = new Chain();
  const w = watcher(c);
  await w.poll([OURS]);
  c.blocks.set(101, [{ hash: h(8), from: PAYER, to: OURS, value: ETH, status: "0x0" }]);
  c.head = 104;
  assert.deepEqual(await w.poll([OURS]), []);
});

test("a reorg that drops the payment's block is reported, and the height is read again", async () => {
  const c = new Chain();
  const w = watcher(c);
  await w.poll([OURS]);
  c.blocks.set(101, [{ hash: h(9), from: PAYER, to: OURS, value: ETH }]);
  c.head = 104;
  assert.equal((await w.poll([OURS]))[0]?.canonical, true);
  c.hashes.set(101, h(0xdead));
  c.blocks.delete(101);
  const out = await w.poll([OURS]);
  assert.equal(out[0]?.canonical, false);
  assert.ok((w.position ?? 999) < 101, "reads that height again");
});

test("with a witness, the money counts only once a second provider shows the same balance change in the same block", async () => {
  const c = new Chain();
  const other = new Chain();
  const w = watcher(c, other);
  await w.poll([OURS]);
  c.blocks.set(101, [{ hash: h(10), from: PAYER, to: OURS, value: ETH }]);
  c.head = 101 + 15;
  const [held] = await w.poll([OURS]);
  assert.equal(held?.depth, 11, "the second provider doesn't show it: held one short of counting");
  other.blocks.set(101, [{ hash: h(10), from: PAYER, to: OURS, value: ETH }]);
  other.head = c.head;
  const [ok] = await w.poll([OURS]);
  assert.equal(ok?.depth, 15);
});
