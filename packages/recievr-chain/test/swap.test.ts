import assert from "node:assert/strict";
import { test } from "node:test";
import { NATIVE, findVerified, settlementAsset } from "@recievr/core";
import { SWAP_ROUTER_02, buildSwap, selector, verifySwap, type PoolQuote } from "../src/index.js";

const eth = findVerified("arbitrum", NATIVE)!;
const usdc = settlementAsset("arbitrum", "USDC");
const arb = findVerified("arbitrum", "0x912CE59144191C1204E64559FE8253a0e49E6548")!;
const WETH = "82af49447d8a07e3bd95bd0d56f35241523fbab1";
const HOT = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65";
const single: PoolQuote = { amountOut: 1_000_000n, fee: 500, gasEstimate: 0n, hops: 1, path: `0x${WETH}0001f4${usdc.address.slice(2).toLowerCase()}` };

test("selectors are the router's real ones", () => {
  assert.equal(selector("exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))"), "04e45aaf");
  assert.equal(selector("exactInput((bytes,address,uint256,uint256))"), "b858183f");
  assert.equal(selector("multicall(uint256,bytes[])"), "5ae401dc");
});

test("native coin in: sent as value, no approval, minimum and deadline enforced by the router", () => {
  const p = buildSwap({ chain: "arbitrum", from: eth, to: usdc, amountIn: 10n ** 17n, quote: single, slippageBps: 50, recipient: HOT, deadline: 1_900_000_000 });
  assert.equal(p.to, SWAP_ROUTER_02.arbitrum);
  assert.equal(p.value, 10n ** 17n);
  assert.deepEqual(p.approvals, []);
  assert.equal(p.minOut, 995_000n);
  assert.ok(p.data.startsWith("0x5ae401dc"));
  assert.ok(p.data.includes("04e45aaf"));
  assert.ok(p.data.includes(HOT.slice(2).toLowerCase()));
  assert.ok(p.data.includes((1_900_000_000).toString(16)));
  assert.ok(p.data.includes(995_000n.toString(16).padStart(64, "0")));
});

test("a token in needs an exact allowance, never an unlimited one", () => {
  const two: PoolQuote = { amountOut: 120_000n, fee: 3000, gasEstimate: 0n, hops: 2, path: `0x${arb.address.slice(2).toLowerCase()}000bb8${WETH}0001f4${usdc.address.slice(2).toLowerCase()}` };
  const p = buildSwap({ chain: "arbitrum", from: arb, to: usdc, amountIn: 10n ** 18n, quote: two, slippageBps: 100, recipient: HOT, deadline: 1_900_000_000 });
  assert.equal(p.value, 0n);
  assert.equal(p.approvals.length, 1);
  assert.equal(p.approvals[0]?.amount, 10n ** 18n);
  assert.ok(p.data.includes("b858183f"));
  assert.doesNotThrow(() => verifySwap(p, { chain: "arbitrum", from: arb, to: usdc, amountIn: 10n ** 18n, minOut: p.minOut, recipient: HOT, now: 1_899_999_900 }));
  assert.throws(() => verifySwap({ ...p, approvals: [{ ...p.approvals[0]!, amount: 2n ** 256n - 1n }] }, { chain: "arbitrum", from: arb, to: usdc, amountIn: 10n ** 18n, minOut: p.minOut, recipient: HOT, now: 1_899_999_900 }), /exact/);
});

test("refuses routes and parameters that could lose money", () => {
  const base = { chain: "arbitrum" as const, from: eth, to: usdc, amountIn: 10n ** 17n, quote: single, slippageBps: 50, recipient: HOT, deadline: 1_900_000_000 };
  assert.throws(() => buildSwap({ ...base, quote: { ...single, path: `0x${WETH}0001f4${"ab".repeat(20)}` } }), /doesn't match/);
  assert.throws(() => buildSwap({ ...base, quote: { ...single, hops: 2, path: `0x${WETH}000bb8${"cd".repeat(20)}0001f4${usdc.address.slice(2).toLowerCase()}` } }), /wrapped native/);
  assert.throws(() => buildSwap({ ...base, slippageBps: 5000 }), /slippage/);
  assert.throws(() => buildSwap({ ...base, recipient: "0x0000000000000000000000000000000000000000" }), /recipient/);
  assert.throws(() => buildSwap({ ...base, to: eth }), /always a token/);
  assert.throws(() => buildSwap({ ...base, chain: "polygon" }), /no exchange router/);
});

test("the signer's check accepts exactly what was asked and nothing else", () => {
  const now = 1_800_000_000;
  const intent = { chain: "arbitrum" as const, from: eth, to: usdc, amountIn: 10n ** 17n, minOut: 990_000n, recipient: HOT, now };
  const good = buildSwap({ chain: "arbitrum", from: eth, to: usdc, amountIn: 10n ** 17n, quote: single, slippageBps: 50, recipient: HOT, deadline: now + 120, floor: 990_000n });
  assert.doesNotThrow(() => verifySwap(good, intent));
  const ATTACKER = "0x000000000000000000000000000000000000dEaD";
  const cases: [string, Parameters<typeof verifySwap>[0], RegExp][] = [
    ["recipient swapped", buildSwap({ chain: "arbitrum", from: eth, to: usdc, amountIn: 10n ** 17n, quote: single, slippageBps: 50, recipient: ATTACKER, deadline: now + 120 }), /somewhere else/],
    ["minimum lowered", buildSwap({ chain: "arbitrum", from: eth, to: usdc, amountIn: 10n ** 17n, quote: single, slippageBps: 300, recipient: HOT, deadline: now + 120 }), /below what was agreed/],
    ["far deadline", buildSwap({ chain: "arbitrum", from: eth, to: usdc, amountIn: 10n ** 17n, quote: single, slippageBps: 50, recipient: HOT, deadline: now + 86_400, floor: 990_000n }), /deadline/],
    ["other contract", { ...good, to: ATTACKER }, /router/],
    ["extra value", { ...good, value: good.value + 1n }, /value/],
    ["raw transfer", { ...good, data: `0x${selector("transfer(address,uint256)")}${"0".repeat(128)}` }, /deadline-guarded/],
  ];
  for (const [name, plan, why] of cases) assert.throws(() => verifySwap(plan, intent), why, name);
  // a floor above the market refuses to build at all
  assert.throws(() => buildSwap({ chain: "arbitrum", from: eth, to: usdc, amountIn: 10n ** 17n, quote: single, slippageBps: 50, recipient: HOT, deadline: now + 120, floor: 2_000_000n }), /below/);
});
