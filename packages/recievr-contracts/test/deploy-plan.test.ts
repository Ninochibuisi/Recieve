import assert from "node:assert/strict";
import { test } from "node:test";
import { JsonRpc } from "@recievr/chain";
import { checkEscrowPlan, checkPlan, type EscrowPlan, type Plan } from "../scripts/deploy-plan.js";

const SAFE = "0x976EA74026E726554dB657fA54763abd0C3a0aa9";
const RELAYER = "0x14dC79964da2C08b23698B3D3cc7Ca32193d9955";
const SWAP = "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45";
const WETH = "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1";
const USDC = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
const FEED = "0x50834F3163758fcC1Df9973b6e91f0F0F0434aD3";
const SEQ = "0xFdB631F5EE196F0ed6FAa767959853A9F217697D";

const plan = (over: Partial<Plan> = {}): Plan => ({ chain: "arbitrum", treasury: SAFE, swapRouter: SWAP, weth: WETH, relayer: RELAYER, sequencerFeed: SEQ, feeds: [{ token: USDC, feed: FEED, maxAge: 86_400, maxBelowBps: 50 }], ...over });

function node(opts: { chainId?: number; contracts?: string[] } = {}) {
  const code = new Set((opts.contracts ?? [SAFE, SWAP, WETH, FEED, SEQ]).map((a) => a.toLowerCase()));
  const fetchImpl = (async (_u: string, init: { body: string }) => {
    const req = JSON.parse(init.body) as { id: number; method: string; params: string[] };
    const result = req.method === "eth_chainId" ? `0x${(opts.chainId ?? 42161).toString(16)}` : code.has(String(req.params[0]).toLowerCase()) ? "0x6080" : "0x";
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }));
  }) as unknown as typeof fetch;
  return new JsonRpc(["https://node.example"], { fetchImpl });
}

test("a good plan gives deployment data that pays the treasury, from no key of ours", async () => {
  const r = await checkPlan(plan(), node());
  assert.deepEqual(r.problems, []);
  assert.ok(r.router!.toLowerCase().includes(SAFE.slice(2).toLowerCase()), "the router pays the treasury");
  assert.ok(r.factory!.toLowerCase().includes(SAFE.slice(2).toLowerCase()), "the factory pays the treasury");
});

test("the plan is refused when the treasury is one key, the network is wrong, or a feed is off", async () => {
  assert.match((await checkPlan(plan(), node({ contracts: [SWAP, WETH, FEED, SEQ] }))).problems.join(), /treasury is a plain address/);
  assert.match((await checkPlan(plan(), node({ chainId: 8453 }))).problems.join(), /network 8453, not arbitrum/);
  assert.match((await checkPlan(plan({ relayer: SAFE }), node())).problems.join(), /relayer must be the relayer key's own address/);
  assert.match((await checkPlan(plan({ feeds: [{ token: USDC, feed: FEED, maxAge: 86_400, maxBelowBps: 500 }] }), node())).problems.join(), /maxBelowBps must be 1 to 200/);
  assert.match((await checkPlan(plan({ treasury: SAFE.toLowerCase() }), node())).problems.join(), /not a checksummed address/);
  assert.match((await checkPlan(plan({ feeds: [{ token: "0x0000000000000000000000000000000000000001", feed: FEED, maxAge: 60, maxBelowBps: 50 }] }), node())).problems.join(), /not a verified token/);
});

test("the contracts that keep money waiting can't be deployed with one key deciding disputes", async () => {
  const DESK = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65";
  const GROUP = "0xa0Ee7A142d267C1f36714E4a8F75612F20a79720";
  for (const kind of ["hold", "local"] as const) {
    const plan = (over: Partial<EscrowPlan> = {}): EscrowPlan => ({ kind, chain: "arbitrum", token: USDC, treasury: SAFE, desk: DESK, resolver: GROUP, ...over });
    const at = node({ contracts: [SAFE, GROUP, USDC] });
    const good = await checkEscrowPlan(plan(), at);
    assert.deepEqual(good.problems, []);
    for (const a of [USDC, SAFE, DESK, GROUP]) assert.ok(good.contract!.toLowerCase().includes(a.slice(2).toLowerCase()));
    assert.match((await checkEscrowPlan(plan(), node({ contracts: [SAFE, USDC] }))).problems.join(), /resolver is a plain address/);
    assert.match((await checkEscrowPlan(plan({ resolver: DESK }), at)).problems.join(), /resolver is a plain address.*must all be different/);
    assert.match((await checkEscrowPlan(plan({ resolver: SAFE }), at)).problems.join(), /must all be different/);
    assert.match((await checkEscrowPlan(plan({ desk: GROUP }), at)).problems.join(), /desk must be the signer's/);
    assert.match((await checkEscrowPlan(plan({ token: WETH }), at)).problems.join(), /isn't a dollar coin/);
    assert.match((await checkEscrowPlan(plan(), node({ chainId: 1, contracts: [SAFE, GROUP] }))).problems.join(), /network 1, not arbitrum/);
    assert.equal((await checkEscrowPlan(plan({ resolver: GROUP.toLowerCase() }), at)).contract, undefined);
  }
});
