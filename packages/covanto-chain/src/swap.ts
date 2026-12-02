/**
 * How any token becomes the settlement token: a swap on a decentralised
 * exchange, built here and signed only by the signer.
 *
 * Built from a live quote (uniswap.ts), the transaction:
 *   - follows exactly the quoted route (one pool, or two through the
 *     wrapped native coin),
 *   - refuses to execute for less than `minOut` (the quote less slippage),
 *     so a price moved by an attacker or the market makes it revert instead
 *     of paying out less,
 *   - pays the output straight to `recipient` (our hot wallet, or in wallet
 *     mode the merchant), never to the router or anyone else,
 *   - expires at `deadline`, so a transaction held back by a validator can't
 *     be executed later at a worse price.
 *
 * Native coins are sent as value and wrapped by the router; tokens need an
 * exact allowance first (never unlimited), returned in `approvals`.
 */
import { NATIVE, type ChainId, type Token } from "@covanto/core";
import { encAddress, encUint, selector } from "./abi.js";
import { tradable, WRAPPED_NATIVE, type PoolQuote } from "./uniswap.js";

/** Uniswap SwapRouter02 deployments. */
export const SWAP_ROUTER_02: Partial<Record<ChainId, string>> = {
  ethereum: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
  arbitrum: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
  base: "0x2626664c2603336E57B271c5C0b26F421741e481",
};

export type SwapPlan = {
  chain: ChainId;
  to: string;
  data: string;
  value: bigint;
  /** Exact allowances to grant before the swap (empty for native coins). */
  approvals: { token: string; spender: string; amount: bigint; data: string }[];
  minOut: bigint;
  deadline: number;
};

const SINGLE = "exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))";
const MULTI = "exactInput((bytes,address,uint256,uint256))";
const MULTICALL = "multicall(uint256,bytes[])";

export function buildSwap(p: { chain: ChainId; from: Token; to: Token; amountIn: bigint; quote: PoolQuote; slippageBps: number; recipient: string; deadline: number; floor?: bigint }): SwapPlan {
  const router = SWAP_ROUTER_02[p.chain];
  if (!router) throw new RangeError(`no exchange router on ${p.chain}`);
  if (p.from.chain !== p.chain || p.to.chain !== p.chain) throw new RangeError("a swap stays on one chain");
  if (p.to.address === NATIVE) throw new RangeError("settlement is always a token");
  if (p.amountIn <= 0n || p.quote.amountOut <= 0n) throw new RangeError("nothing to swap");
  if (!Number.isInteger(p.slippageBps) || p.slippageBps < 1 || p.slippageBps > 300) throw new RangeError("slippage must be 1 to 300 bps");
  if (!/^0x[0-9a-fA-F]{40}$/.test(p.recipient) || /^0x0{40}$/.test(p.recipient)) throw new RangeError("recipient must be a real address");
  const tokenIn = tradable(p.from) as string;
  const tokenOut = tradable(p.to) as string;
  // The route must start and end where we think it does.
  const path = p.quote.path.toLowerCase();
  if (!path.startsWith(tokenIn.toLowerCase()) || !path.endsWith(tokenOut.slice(2).toLowerCase())) throw new Error("quote route doesn't match the tokens");
  if (p.quote.hops === 2 && path.slice(48, 88) !== (WRAPPED_NATIVE[p.chain] as string).slice(2).toLowerCase()) throw new Error("two-hop routes only go through the wrapped native coin");

  // never accept less than the caller's floor (the price the customer was quoted, less our margin)
  if (p.floor !== undefined && p.quote.amountOut < p.floor) throw new Error("the market is below this conversion's minimum right now");
  const fromQuote = (p.quote.amountOut * BigInt(10_000 - p.slippageBps)) / 10_000n;
  const minOut = p.floor !== undefined && p.floor > fromQuote ? p.floor : fromQuote;
  let inner: string;
  if (p.quote.hops === 1) {
    const fee = BigInt(parseInt(path.slice(42, 48), 16));
    inner = `0x${selector(SINGLE)}${encAddress(tokenIn)}${encAddress(tokenOut)}${encUint(fee)}${encAddress(p.recipient)}${encUint(p.amountIn)}${encUint(minOut)}${encUint(0n)}`;
  } else {
    const raw = path.slice(2);
    const len = raw.length / 2;
    inner = `0x${selector(MULTI)}${encUint(32n)}${encUint(128n)}${encAddress(p.recipient)}${encUint(p.amountIn)}${encUint(minOut)}${encUint(BigInt(len))}${raw.padEnd(Math.ceil(len / 32) * 64, "0")}`;
  }
  // multicall(deadline, [inner]): the router refuses it after the deadline.
  const body = inner.slice(2);
  const bodyLen = body.length / 2;
  const data = `0x${selector(MULTICALL)}${encUint(BigInt(p.deadline))}${encUint(64n)}${encUint(1n)}${encUint(32n)}${encUint(BigInt(bodyLen))}${body.padEnd(Math.ceil(bodyLen / 32) * 64, "0")}`;
  const native = p.from.address === NATIVE;
  const approvals = native ? [] : [{ token: tokenIn, spender: router, amount: p.amountIn, data: `0x${selector("approve(address,uint256)")}${encAddress(router)}${encUint(p.amountIn)}` }];
  return { chain: p.chain, to: router, data, value: native ? p.amountIn : 0n, approvals, minOut, deadline: p.deadline };
}

/**
 * The signer's check: decodes a prepared swap and confirms it does only what
 * was asked. The signer never signs calldata it hasn't checked this way, so a
 * compromised API can't send funds elsewhere or accept a worse price.
 */
export function verifySwap(plan: Pick<SwapPlan, "to" | "data" | "value" | "approvals">, intent: { chain: ChainId; from: Token; to: Token; amountIn: bigint; minOut: bigint; recipient: string; now: number; maxDeadlineSeconds?: number }): void {
  const fail = (why: string): never => {
    throw new Error(`swap refused: ${why}`);
  };
  const router = SWAP_ROUTER_02[intent.chain];
  if (!router || plan.to.toLowerCase() !== router.toLowerCase()) fail("not the known exchange router");
  const d = plan.data.toLowerCase();
  if (!/^0x[0-9a-f]*$/.test(d) || !d.startsWith(`0x${selector(MULTICALL)}`)) fail("not a deadline-guarded call");
  const w = (i: number) => d.slice(10 + i * 64, 10 + (i + 1) * 64);
  const deadline = Number(BigInt(`0x${w(0)}`));
  if (deadline < intent.now || deadline > intent.now + (intent.maxDeadlineSeconds ?? 600)) fail("deadline out of range");
  if (BigInt(`0x${w(1)}`) !== 64n || BigInt(`0x${w(2)}`) !== 1n || BigInt(`0x${w(3)}`) !== 32n) fail("exactly one swap per transaction");
  const innerLen = Number(BigInt(`0x${w(4)}`));
  const inner = d.slice(10 + 5 * 64, 10 + 5 * 64 + innerLen * 2);
  const iw = (i: number) => inner.slice(8 + i * 64, 8 + (i + 1) * 64);
  const addr = (word: string) => `0x${word.slice(24)}`;
  const tokenIn = (tradable(intent.from) as string).toLowerCase();
  const tokenOut = (tradable(intent.to) as string).toLowerCase();
  let recipient: string, amountIn: bigint, minOut: bigint;
  if (inner.startsWith(selector(SINGLE))) {
    if (addr(iw(0)) !== tokenIn || addr(iw(1)) !== tokenOut) fail("wrong tokens");
    recipient = addr(iw(3));
    amountIn = BigInt(`0x${iw(4)}`);
    minOut = BigInt(`0x${iw(5)}`);
    if (BigInt(`0x${iw(6)}`) !== 0n) fail("unexpected price limit");
  } else if (inner.startsWith(selector(MULTI))) {
    recipient = addr(iw(2));
    amountIn = BigInt(`0x${iw(3)}`);
    minOut = BigInt(`0x${iw(4)}`);
    const len = Number(BigInt(`0x${iw(5)}`));
    const path = `0x${inner.slice(8 + 6 * 64, 8 + 6 * 64 + len * 2)}`;
    if (len !== 66 || !path.startsWith(tokenIn) || !path.endsWith(tokenOut.slice(2)) || path.slice(48, 88) !== (WRAPPED_NATIVE[intent.chain] as string).slice(2).toLowerCase()) fail("unexpected route");
  } else return fail("unknown swap");
  if (recipient.toLowerCase() !== intent.recipient.toLowerCase()) fail("output goes somewhere else");
  if (amountIn !== intent.amountIn) fail("wrong amount");
  if (minOut < intent.minOut) fail("minimum is below what was agreed");
  const native = intent.from.address === NATIVE;
  if (plan.value !== (native ? intent.amountIn : 0n)) fail("wrong value");
  if (native ? plan.approvals.length !== 0 : plan.approvals.length !== 1 || plan.approvals[0]!.amount !== intent.amountIn || plan.approvals[0]!.spender.toLowerCase() !== router!.toLowerCase() || plan.approvals[0]!.token.toLowerCase() !== tokenIn) fail("approval must be exact");
}
