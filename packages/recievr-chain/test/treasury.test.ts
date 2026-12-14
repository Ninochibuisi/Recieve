import assert from "node:assert/strict";
import { test } from "node:test";
import { JsonRpc, treasuryProblems } from "../src/index.js";

const SAFE = "0x976EA74026E726554dB657fA54763abd0C3a0aa9";
const OTHER = "0x14dC79964da2C08b23698B3D3cc7Ca32193d9955";
const ROUTER = "0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f";

function chain(code: Record<string, string>, treasuries: Record<string, string>) {
  const fetchImpl = (async (_url: string, init: { body: string }) => {
    const req = JSON.parse(init.body) as { id: number; method: string; params: [any, string] };
    const result = req.method === "eth_getCode" ? (code[req.params[0].toLowerCase()] ?? "0x") : `0x${(treasuries[req.params[0].to.toLowerCase()] ?? "0x").slice(2).toLowerCase().padStart(64, "0")}`;
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }));
  }) as unknown as typeof fetch;
  return new JsonRpc(["https://one.example"], { fetchImpl });
}

test("the treasury must be a multisig contract, and every deployed contract must pay it", async () => {
  const ok = chain({ [SAFE.toLowerCase()]: "0x6080" }, { [ROUTER.toLowerCase()]: SAFE });
  assert.deepEqual(await treasuryProblems(ok, "arbitrum", SAFE, [{ name: "router", address: ROUTER }]), []);

  const plainKey = chain({}, { [ROUTER.toLowerCase()]: SAFE });
  assert.match((await treasuryProblems(plainKey, "arbitrum", SAFE, [{ name: "router", address: ROUTER }]))[0]!, /plain address, not a multisig/);

  const elsewhere = chain({ [SAFE.toLowerCase()]: "0x6080" }, { [ROUTER.toLowerCase()]: OTHER });
  assert.match((await treasuryProblems(elsewhere, "arbitrum", SAFE, [{ name: "router", address: ROUTER }]))[0]!, /pays its fee to 0x14dc79964da2c08b23698b3d3cc7ca32193d9955, not to the treasury/);
});
