/** Reading the local-payments contract: believed only when two providers tell the same story, at a settled block. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { JsonRpc, LocalReader, recoverSigner } from "../src/index.js";

const w = (n: bigint | number) => BigInt(n).toString(16).padStart(64, "0");
const order = (state: number, merchant = 0x3e) => `0x${[0xaa, merchant, 100, 5, 1_800_000_900, 0, state, 7].map(w).join("")}`;
const C = { chain: "base" as const, address: "0x5FbDB2315678afecb367f032d93F642f64180aa3" };
const KEY = `0x${"ab".repeat(32)}`;
const node = (name: string, head: number, answer: string, asked: string[] = []) =>
  new JsonRpc([`https://${name}.example`], {
    fetchImpl: (async (_u: string, init: { body: string }) => {
      const q = JSON.parse(init.body) as { id: number; method: string; params: unknown[] };
      if (q.method === "eth_call") asked.push(String(q.params[1]));
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: q.id, result: q.method === "eth_blockNumber" ? `0x${head.toString(16)}` : answer }));
    }) as unknown as typeof fetch,
  });

test("both providers agree: the order is read a few blocks back from the slower one", async () => {
  const asked: string[] = [];
  const o = await new LocalReader([node("a", 100, order(1), asked), node("b", 90, order(1), asked)], C, 10).order(KEY);
  assert.deepEqual([o.state, o.amount, o.payBy, o.ref], ["reserved", 100n, 1_800_000_900, `0x${w(7)}`]);
  assert.deepEqual(asked, ["0x50", "0x50"]);
});

test("PEN: one lying provider, a garbled answer or a single provider is never enough", async () => {
  await assert.rejects(new LocalReader([node("a", 100, order(1)), node("b", 100, order(3))], C, 1).order(KEY), /disagree/);
  await assert.rejects(new LocalReader([node("a", 100, order(1)), node("b", 100, order(1, 0x66))], C, 1).order(KEY), /disagree/);
  for (const bad of ["0x", order(9), order(1).slice(0, -2)]) await assert.rejects(new LocalReader([node("a", 9, bad), node("b", 9, bad)], C, 1).order(KEY), /isn't readable/);
  assert.throws(() => new LocalReader([node("a", 1, order(1))], C, 1), /two independent providers/);
  for (const sig of ["0x", `0x${"00".repeat(65)}`, `0x${"11".repeat(64)}1d`]) assert.equal(recoverSigner(KEY, sig), null);
});
