import assert from "node:assert/strict";
import { test } from "node:test";
import { JsonRpc, tokenHoldings } from "../src/index.js";

const TOKEN = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
const HOT = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
const TOPUP = "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc";

/** Two nodes; `lie` makes the second report a different balance. */
function nodes(balances: Record<string, bigint>, lie = 0n) {
  const seen: unknown[] = [];
  const fetchImpl = (async (url: string, init: { body: string }) => {
    const req = JSON.parse(init.body) as { id: number; method: string; params: [{ to: string; data: string }, string] };
    seen.push(req);
    const result =
      req.method === "eth_blockNumber"
        ? "0x64"
        : `0x${((balances[`0x${req.params[0].data.slice(-40)}`] ?? 0n) + (url.includes("two") ? lie : 0n)).toString(16)}`;
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }));
  }) as unknown as typeof fetch;
  return { rpc: new JsonRpc(["https://one.example", "https://two.example"], { fetchImpl }), seen };
}

test("holdings: every node is asked at one settled block and the totals must agree", async () => {
  const { rpc, seen } = nodes({ [HOT.toLowerCase()]: 7n, [TOPUP.toLowerCase()]: 5n });
  const h = await tokenHoldings(rpc, TOKEN, [HOT, TOPUP], 20);
  assert.deepEqual(h, { block: 80, total: 12n });
  const calls = seen.filter((r) => (r as { method: string }).method === "eth_call") as { params: [unknown, string] }[];
  assert.equal(calls.length, 4, "two holders, asked of both nodes");
  assert.ok(calls.every((c) => c.params[1] === "0x50"), "at the settled block, never latest");
});

test("holdings: nodes that disagree are an error, never a number", async () => {
  const { rpc } = nodes({ [HOT.toLowerCase()]: 7n }, 1n);
  await assert.rejects(tokenHoldings(rpc, TOKEN, [HOT], 20), /disagree/);
});

test("holdings: malformed addresses and answers are refused", async () => {
  const { rpc } = nodes({});
  await assert.rejects(tokenHoldings(rpc, "not-a-token", [HOT], 20));
  await assert.rejects(tokenHoldings(rpc, TOKEN, ["0x123"], 20));
});
