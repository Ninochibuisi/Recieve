/**
 * Live checks against real chains. Skipped unless RECIEVE_LIVE=1 (CI has no
 * network). Run with: pnpm --filter @recieve/chain test:live
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { NATIVE, findVerified, settlementAsset, type Token } from "@recieve/core";
import { CatalogScreening, LivePrices, OnChainRoutes, buildSwap, defaultRpcs, quoteExactIn, verifySwap } from "../src/index.js";

const live = process.env.RECIEVE_LIVE === "1";
const rpcs = defaultRpcs();
const prices = new LivePrices(rpcs);
const routes = new OnChainRoutes(prices, rpcs);
const usd = (micro: bigint) => (Number(micro) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 4 });

test("every oracle feed proves itself on chain", { skip: !live }, async () => {
  const r = await prices.init();
  console.log(`  verified ${r.verified} feeds; dropped: ${r.dropped.length ? r.dropped.join("; ") : "none"}`);
  assert.ok(r.verified >= 20);
});

test("live prices come from at least two agreeing sources", { skip: !live }, async () => {
  for (const a of ["ETH", "BTC", "SOL", "USDC", "USDT", "BNB", "LINK", "ARB"]) {
    const p = await prices.price(a);
    assert.ok(p.ok, `${a}: ${JSON.stringify(p, (_k, v) => (typeof v === "bigint" ? String(v) : v))}`);
    console.log(`  ${a.padEnd(5)} $${usd(p.microUsd)}  from ${p.sources} sources (${p.sourceNames.join(", ")}), spread ${p.spreadBps} bps`);
    assert.ok(p.sources >= 2);
  }
});

test("stablecoins are within parity", { skip: !live }, async () => {
  const screening = new CatalogScreening(prices);
  for (const [chain, sym] of [["arbitrum", "USDC"], ["ethereum", "USDT"], ["base", "USDC"]] as const) {
    const f = await screening.facts(chain, settlementAsset(chain, sym).address);
    console.log(`  ${sym} on ${chain}: ${f?.parityDeviationBps} bps from $1`);
    assert.ok(f && Math.abs(f.parityDeviationBps ?? 999) <= 50);
  }
});

test("the exchange quoter on each chain agrees with the oracle within 2%", { skip: !live }, async () => {
  const eth = await prices.price("ETH");
  assert.ok(eth.ok);
  for (const chain of ["ethereum", "arbitrum", "base"] as const) {
    const q = await quoteExactIn(rpcs[chain]!, chain, findVerified(chain, NATIVE) as Token, settlementAsset(chain, "USDC"), 10n ** 17n);
    assert.ok(q, `no quote on ${chain}`);
    const implied = q.amountOut * 10n; // USDC per 1 ETH
    const off = Number(((implied > eth.microUsd ? implied - eth.microUsd : eth.microUsd - implied) * 10_000n) / eth.microUsd);
    console.log(`  ${chain.padEnd(8)} pool pays $${usd(implied)} per ETH (fee tier ${q.fee / 10000}%), ${off} bps from oracle`);
    assert.ok(off <= 200);
  }
});

test("live conversion routes: same chain from the pool, other chains from the oracles", { skip: !live }, async () => {
  const usdc = settlementAsset("arbitrum", "USDC");
  const cases: [string, Token, bigint][] = [
    ["0.05 ETH on Arbitrum", findVerified("arbitrum", NATIVE) as Token, 5n * 10n ** 16n],
    ["150 ARB on Arbitrum", findVerified("arbitrum", "0x912CE59144191C1204E64559FE8253a0e49E6548") as Token, 150n * 10n ** 18n],
    ["0.001 BTC on Bitcoin", findVerified("bitcoin", NATIVE) as Token, 100_000n],
    ["1 SOL on Solana", findVerified("solana", NATIVE) as Token, 10n ** 9n],
    ["0.05 ETH on Base", findVerified("base", NATIVE) as Token, 5n * 10n ** 16n],
  ];
  const arb = await routes.route(cases[1]![1], usdc, cases[1]![2]);
  assert.equal(arb?.source, "pool", "ARB should find a live two-hop route through ETH");
  for (const [label, from, amount] of cases) {
    const r = await routes.route(from, usdc, amount);
    assert.ok(r, `no route for ${label}`);
    console.log(`  ${label.padEnd(22)} -> ${(Number(r.expectedOut) / 1e6).toFixed(2)} USDC on Arbitrum  impact ${r.priceImpactBps} bps  ${r.source === "pool" ? "live pool" : "oracle price less margin"}${r.crossChain ? ", cross-chain" : ""}`);
    assert.ok(r.priceImpactBps <= 100);
  }
});

test("the watcher reads real USDC transfers with depth, reorg and success checks", { skip: !live }, async () => {
  const { scanTransfers } = await import("../src/index.js");
  const usdc = settlementAsset("arbitrum", "USDC").address;
  const head = Number(BigInt(await rpcs.arbitrum!.call<string>("eth_blockNumber", [])));
  const all = await scanTransfers(rpcs.arbitrum!, "arbitrum", { tokens: [usdc], fromBlock: head - 40, toBlock: head - 20 });
  assert.ok(all.transfers.length > 0, "USDC on Arbitrum always has transfers in 20 blocks");
  const t = all.transfers[0]!;
  // Watching that recipient finds the same transfer, judged the same way.
  const mine = await scanTransfers(rpcs.arbitrum!, "arbitrum", { tokens: [usdc], to: [t.to], fromBlock: t.blockNumber, toBlock: t.blockNumber });
  const again = mine.transfers.find((x) => x.txHash === t.txHash && x.logIndex === t.logIndex);
  assert.ok(again);
  assert.equal(again.amount, t.amount);
  assert.ok(again.canonical && again.succeeded && again.depth >= 20);
  // Private mode finds it too, without sending the address to the node.
  const priv = await scanTransfers(rpcs.arbitrum!, "arbitrum", { tokens: [usdc], to: [t.to], fromBlock: t.blockNumber, toBlock: t.blockNumber, private: true });
  const same = priv.transfers.find((x) => x.txHash === t.txHash && x.logIndex === t.logIndex);
  assert.ok(same && same.amount === t.amount && same.succeeded && same.canonical);
  console.log(`  ${all.transfers.length} USDC transfers in 20 blocks; e.g. ${(Number(t.amount) / 1e6).toFixed(2)} USDC to ${t.to.slice(0, 10)}..., depth ${again.depth}, canonical ${again.canonical}, succeeded ${again.succeeded}`);
});

test("a built swap really converts on chain: exact quote, refuses a worse price, refuses to run late", { skip: !live }, async () => {
  const rpc = rpcs.arbitrum!;
  const eth = findVerified("arbitrum", NATIVE)!;
  const usdc = settlementAsset("arbitrum", "USDC");
  const amountIn = 10n ** 17n;
  const q = (await quoteExactIn(rpc, "arbitrum", eth, usdc, amountIn))!;
  const from = "0x1111111111111111111111111111111111111111"; // simulated: given 1 ETH for this call only
  const hot = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65";
  const now = Math.floor(Date.now() / 1000);
  const sim = (plan: ReturnType<typeof buildSwap>) =>
    rpc.call<string>("eth_call", [{ from, to: plan.to, data: plan.data, value: `0x${plan.value.toString(16)}` }, "latest", { [from]: { balance: "0xde0b6b3a7640000" } }]);
  const plan = buildSwap({ chain: "arbitrum", from: eth, to: usdc, amountIn, quote: q, slippageBps: 50, recipient: hot, deadline: now + 300 });
  verifySwap(plan, { chain: "arbitrum", from: eth, to: usdc, amountIn, minOut: plan.minOut, recipient: hot, now });
  const out = BigInt(`0x${(await sim(plan)).slice(-64)}`);
  assert.ok(out >= plan.minOut, "pays at least the minimum");
  console.log(`  0.1 ETH -> ${(Number(out) / 1e6).toFixed(6)} USDC to the hot wallet (quoted ${(Number(q.amountOut) / 1e6).toFixed(6)}, floor ${(Number(plan.minOut) / 1e6).toFixed(6)})`);
  // someone moves the price (here: we pretend the quote was 3% better than reality) -> reverts, nothing lost
  const greedy = buildSwap({ chain: "arbitrum", from: eth, to: usdc, amountIn, quote: { ...q, amountOut: (q.amountOut * 103n) / 100n }, slippageBps: 50, recipient: hot, deadline: now + 300 });
  await assert.rejects(sim(greedy), /too little|revert/i);
  // held back past its deadline -> reverts
  const late = buildSwap({ chain: "arbitrum", from: eth, to: usdc, amountIn, quote: q, slippageBps: 50, recipient: hot, deadline: now - 60 });
  await assert.rejects(sim(late), /too old|revert/i);
});
