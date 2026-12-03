/**
 * Live conversion quotes from Uniswap v3's quoter contract: exactly what a
 * swap of `amountIn` would return right now, across the usual fee tiers.
 * Read-only (eth_call); nothing is signed or sent.
 */
import { NATIVE, type ChainId, type Token } from "@recieve/core";
import { call, decUint, encAddress, encUint, selector, words } from "./abi.js";
import type { JsonRpc } from "./rpc.js";

/** QuoterV2 deployments. Each is proved at startup by quoting against the oracle price. */
export const QUOTER_V2: Partial<Record<ChainId, string>> = {
  ethereum: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e",
  arbitrum: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e",
  base: "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a",
};

/** Wrapped native coin per chain: native coins trade through it. */
export const WRAPPED_NATIVE: Partial<Record<ChainId, string>> = {
  ethereum: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
  arbitrum: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
  base: "0x4200000000000000000000000000000000000006",
};

export const FEE_TIERS = [100, 500, 3000, 10000] as const;

export const tradable = (t: Token): string | null => (t.address === NATIVE ? (WRAPPED_NATIVE[t.chain] ?? null) : t.address);

/** `path` is the packed route (token, fee, token[, fee, token]) the swap must follow. */
export type PoolQuote = { amountOut: bigint; fee: number; gasEstimate: bigint; hops: 1 | 2; path: string };

/** Best single-pool quote across fee tiers, or null when no pool has liquidity. */
export async function quoteExactIn(rpc: JsonRpc, chain: ChainId, from: Token, to: Token, amountIn: bigint): Promise<PoolQuote | null> {
  const quoter = QUOTER_V2[chain];
  const tokenIn = tradable(from);
  const tokenOut = tradable(to);
  if (!quoter || !tokenIn || !tokenOut || tokenIn.toLowerCase() === tokenOut.toLowerCase()) return null;
  const sig = "quoteExactInputSingle((address,address,uint256,uint24,uint160))";
  const results = await Promise.all(
    FEE_TIERS.map(async (fee) => {
      try {
        const data = call(sig, encAddress(tokenIn), encAddress(tokenOut), encUint(amountIn), encUint(BigInt(fee)), encUint(0n));
        const w = words(await rpc.ethCall(quoter, data));
        return { amountOut: decUint(w[0] as string), fee, gasEstimate: decUint(w[3] ?? "0"), hops: 1, path: `0x${(tokenIn.slice(2) + fee.toString(16).padStart(6, "0") + tokenOut.slice(2)).toLowerCase()}` } satisfies PoolQuote;
      } catch {
        return null; // no pool at this tier, or not enough liquidity
      }
    }),
  );
  let best: PoolQuote | null = null;
  for (const r of results) if (r && r.amountOut > 0n && (!best || r.amountOut > best.amountOut)) best = r;
  // Tokens that mostly trade against the wrapped native coin: try two hops through it.
  const via = WRAPPED_NATIVE[chain];
  if (via && tokenIn.toLowerCase() !== via.toLowerCase() && tokenOut.toLowerCase() !== via.toLowerCase()) {
    const two = await twoHop(rpc, quoter, tokenIn, via, tokenOut, amountIn);
    if (two && (!best || two.amountOut > best.amountOut)) best = two;
  }
  return best;
}

/** quoteExactInput(bytes path, uint256 amountIn) across the common fee pairs. */
async function twoHop(rpc: JsonRpc, quoter: string, a: string, b: string, c: string, amountIn: bigint): Promise<PoolQuote | null> {
  const pairs: [number, number][] = [
    [3000, 500],
    [500, 500],
    [3000, 3000],
    [10000, 500],
  ];
  const fee3 = (f: number) => f.toString(16).padStart(6, "0");
  const results = await Promise.all(
    pairs.map(async ([f1, f2]) => {
      const path = a.slice(2) + fee3(f1) + b.slice(2) + fee3(f2) + c.slice(2); // 66 bytes
      const len = path.length / 2;
      const data = `0x${selector("quoteExactInput(bytes,uint256)")}${encUint(64n)}${encUint(amountIn)}${encUint(BigInt(len))}${path.toLowerCase().padEnd(Math.ceil(len / 32) * 64, "0")}`;
      try {
        const w = words(await rpc.ethCall(quoter, data));
        return { amountOut: decUint(w[0] as string), fee: f1, gasEstimate: decUint(w[3] ?? "0"), hops: 2, path: `0x${path.toLowerCase()}` } satisfies PoolQuote;
      } catch {
        return null;
      }
    }),
  );
  let best: PoolQuote | null = null;
  for (const r of results) if (r && r.amountOut > 0n && (!best || r.amountOut > best.amountOut)) best = r;
  return best;
}
