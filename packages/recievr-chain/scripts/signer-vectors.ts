/**
 * Test vectors for the signer service (Senfive services/signer, Go): the
 * calls this package builds, and what its checks say about them. The signer's
 * own checks must agree byte for byte.
 *
 *   npx tsx packages/recievr-chain/scripts/signer-vectors.ts > ../senfive/services/signer/testdata/vectors.json
 */
import { findVerified, NATIVE, type Token } from "@recievr/core";
import { HDKey } from "@scure/bip32";
import { XpubAddresses, buildSwap, checkRelay, encodeFlush, encodeFlushSwap, forwarderAddress, intentHash, verifySwap } from "../src/index.js";

const FACTORY = "0x5FbDB2315678afecb367f056614E83Fa4D3D1eA0";
const usdc = findVerified("arbitrum", "0xaf88d065e77c8cC2239327C5EDb3A432268e5831") as Token;
const usdt = findVerified("arbitrum", "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9") as Token;
const eth = { ...usdc, address: NATIVE, symbol: "ETH", decimals: 18 } as Token;
const WETH = "0x82af49447d8a07e3bd95bd0d56f35241523fbab1";
const intent = { ref: `0x${"ab".repeat(32)}`, merchant: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", token: usdc.address };
const strip = (a: string) => a.slice(2).toLowerCase();
const singlePath = `0x${strip(usdt.address)}000064${strip(usdc.address)}`;
const twoPath = `0x${strip(usdt.address)}0001f4${strip(WETH)}0001f4${strip(usdc.address)}`;

const flushSwap = encodeFlushSwap(intent, usdt.address, singlePath, 990_000n);
const relay = [
  { name: "flush", tokenIn: usdc.address, minOut: "0", tx: { to: FACTORY, data: encodeFlush(intent), value: "0" } },
  { name: "flushSwap one pool", tokenIn: usdt.address, minOut: "990000", tx: { to: FACTORY, data: flushSwap, value: "0" } },
  { name: "flushSwap two pools", tokenIn: usdt.address, minOut: "990000", tx: { to: FACTORY, data: encodeFlushSwap(intent, usdt.address, twoPath, 990_000n), value: "0" } },
  { name: "lower minimum than asked", tokenIn: usdt.address, minOut: "990001", tx: { to: FACTORY, data: flushSwap, value: "0" } },
  { name: "another contract", tokenIn: usdc.address, minOut: "0", tx: { to: "0x0000000000000000000000000000000000000001", data: encodeFlush(intent), value: "0" } },
  { name: "carries value", tokenIn: usdc.address, minOut: "0", tx: { to: FACTORY, data: encodeFlush(intent), value: "1" } },
  { name: "another checkout", tokenIn: usdc.address, minOut: "0", tx: { to: FACTORY, data: encodeFlush({ ...intent, ref: `0x${"cd".repeat(32)}` }), value: "0" } },
  { name: "route ends elsewhere", tokenIn: usdt.address, minOut: "990000", tx: { to: FACTORY, data: encodeFlushSwap(intent, usdt.address, `0x${strip(usdt.address)}000064${strip(WETH)}`, 990_000n), value: "0" } },
].map((v) => ({ ...v, result: checkRelay(FACTORY, { intent, tokenIn: v.tokenIn, minOut: BigInt(v.minOut), tx: v.tx }) }));

const now = 1_765_000_000;
const recipient = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const mk = (from: Token, path: string, hops: 1 | 2, amountIn: bigint) =>
  buildSwap({ chain: "arbitrum", from, to: usdc, amountIn, quote: { amountOut: 1_000_000n, fee: 100, gasEstimate: 100_000n, hops, path }, slippageBps: 50, recipient, deadline: now + 300 });
const single = mk(usdt, singlePath, 1, 1_000_000n);
const multi = mk(usdt, twoPath, 2, 1_000_000n);
const native = mk(eth, `0x${strip(WETH)}0001f4${strip(usdc.address)}`, 1, 10n ** 15n);
const ser = (p: ReturnType<typeof mk>) => ({ to: p.to, data: p.data, value: p.value.toString(), approvals: p.approvals.map((a) => ({ ...a, amount: a.amount.toString() })), minOut: p.minOut.toString(), deadline: p.deadline });
const ask = (from: Token, amountIn: bigint, minOut: bigint, r = recipient) => ({ chain: "arbitrum", from: from.address, to: usdc.address, amountIn: amountIn.toString(), minOut: minOut.toString(), recipient: r });
const check = (plan: ReturnType<typeof mk>, a: ReturnType<typeof ask>, fromTok: Token) => {
  try {
    verifySwap(plan, { chain: "arbitrum", from: fromTok, to: usdc, amountIn: BigInt(a.amountIn), minOut: BigInt(a.minOut), recipient: a.recipient, now });
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }
};
const swaps = [
  { name: "one pool", plan: single, ask: ask(usdt, 1_000_000n, single.minOut), tok: usdt },
  { name: "two pools", plan: multi, ask: ask(usdt, 1_000_000n, multi.minOut), tok: usdt },
  { name: "native coin", plan: native, ask: ask(eth, 10n ** 15n, native.minOut), tok: eth },
  { name: "minimum above the built one", plan: single, ask: ask(usdt, 1_000_000n, single.minOut + 1n), tok: usdt },
  { name: "pays someone else", plan: single, ask: ask(usdt, 1_000_000n, single.minOut, "0x90F79bf6EB2c4f870365E785982E1f101E93b906"), tok: usdt },
  { name: "different amount", plan: single, ask: ask(usdt, 999_999n, single.minOut), tok: usdt },
].map((v) => ({ name: v.name, plan: ser(v.plan), ask: v.ask, now, result: check(v.plan, v.ask, v.tok) }));

const seed = new Uint8Array(32).fill(7);
const root = HDKey.fromMasterSeed(seed);
const branch = (path: string) => {
  const xpub = root.derive(path).publicExtendedKey;
  const d = new XpubAddresses({ arbitrum: xpub }, async () => 0);
  return { path, xpub, children: [0, 1, 5, 2_147_483_647].map((i) => ({ index: i, address: d.derive("arbitrum", i) })) };
};
const hd = { seed: Buffer.from(seed).toString("hex"), branches: [branch("m/44'/60'/0'/1"), branch("m/44'/60'/0'/2")] };
const addresses = { factory: FACTORY, intent, intentHash: intentHash(intent), forwarder: forwarderAddress(FACTORY, intent) };
console.log(JSON.stringify({ hd, factory: FACTORY, intent, addresses, relay, swaps, routers: { arbitrum: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45" }, wrapped: { arbitrum: WETH } }, null, 2));
