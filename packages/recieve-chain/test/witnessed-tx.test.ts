import assert from "node:assert/strict";
import { test } from "node:test";
import { JsonRpc, TRANSFER_TOPIC, WitnessGate, witnessedTransfersInTx } from "../src/index.js";

const TOKEN = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
const FROM = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65";
const TO = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
const TX = `0x${"ab".repeat(32)}`;
const BLOCK = `0x${"cd".repeat(32)}`;
const pad = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, "0")}`;
const log = { address: TOKEN.toLowerCase(), topics: [TRANSFER_TOPIC, pad(FROM), pad(TO)], data: `0x${(5_000_000n).toString(16).padStart(64, "0")}`, blockHash: BLOCK, blockNumber: "0x64", transactionHash: TX, logIndex: "0x0" };

function rpc(handle: (method: string, params: any[]) => unknown) {
  const fetchImpl = (async (_u: string, init: { body: string }) => {
    const req = JSON.parse(init.body) as { id: number; method: string; params: any[] };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: handle(req.method, req.params) }));
  }) as unknown as typeof fetch;
  return new JsonRpc(["https://node.example"], { fetchImpl });
}

const main = rpc((m) => (m === "eth_getTransactionReceipt" ? { status: "0x1", blockNumber: "0x64", blockHash: BLOCK, logs: [log] } : m === "eth_blockNumber" ? "0x2710" : { hash: BLOCK }));

test("our own payout counts only once a second provider holds the same transfer in the same block", async () => {
  let witnessSays: "same" | "other block" | "other amount" | "down" = "other block";
  const witness = rpc((m) => {
    if (witnessSays === "down") throw new Error("down");
    if (m === "eth_getBlockByNumber") return { hash: witnessSays === "other block" ? `0x${"ee".repeat(32)}` : BLOCK };
    return [{ ...log, data: witnessSays === "other amount" ? `0x${(9_000_000n).toString(16).padStart(64, "0")}` : log.data }];
  });
  const held: string[] = [];
  const gate = new WitnessGate({ rpc: witness, countAt: 240, held: (h) => void held.push(h.verdict) });
  const depth = async () => (await witnessedTransfersInTx(main, gate, "arbitrum", TX))[0]!.depth;
  assert.equal(await depth(), 239, "a different block: held one short");
  witnessSays = "other amount";
  assert.equal(await depth(), 239, "a different amount: held");
  witnessSays = "same";
  assert.ok((await depth()) >= 240, "agreed: counts");
  witnessSays = "down";
  assert.ok((await depth()) >= 240, "once agreed it stays agreed");
  assert.deepEqual(held, ["disagrees", "disagrees"]);
});
