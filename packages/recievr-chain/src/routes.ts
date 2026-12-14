/**
 * The engine's RoutePort, backed by the chain.
 *
 * Same-chain conversions on a supported exchange are quoted from the live
 * pool, and the quote is checked against the oracle price: a pool paying
 * much more than the oracle says is treated as manipulated and refused.
 * Everything else (another chain, Bitcoin, Solana, Tron) is priced from the
 * oracles with a conversion margin, and executed later by the treasury.
 */
import { settlementAsset, type Route, type RoutePort, type Token } from "@recievr/core";
import { LivePrices, oracleAsset } from "./prices.js";
import type { JsonRpc } from "./rpc.js";
import { QUOTER_V2, quoteExactIn } from "./uniswap.js";

export type RouteOptions = {
  /** Margin kept on oracle-priced conversions to cover execution, in basis points. */
  crossChainMarginBps?: number;
  /** Refuse a pool quote this far above the oracle value. */
  maxPoolPremiumBps?: number;
  quoteSeconds?: number;
  /** The engine's clock, so a route's end is measured on the same clock that checks it. */
  clock?: () => Date;
};

export class OnChainRoutes implements RoutePort {
  private readonly margin: number;
  private readonly premium: number;
  private readonly ttl: number;
  private readonly clock: () => Date;

  constructor(
    private readonly prices: LivePrices,
    private readonly rpcs: Partial<Record<Token["chain"], JsonRpc>>,
    opts: RouteOptions = {},
  ) {
    this.margin = opts.crossChainMarginBps ?? 40;
    this.premium = opts.maxPoolPremiumBps ?? 200;
    this.ttl = opts.quoteSeconds ?? 30;
    this.clock = opts.clock ?? (() => new Date());
  }

  /** What `amountIn` of `from` is worth in `to`, at oracle prices, in `to` base units. */
  async oracleValue(from: Token, to: Token, amountIn: bigint): Promise<bigint | null> {
    const pf = await this.prices.price(from.symbol);
    const pt = await this.prices.price(to.symbol);
    if (!pf.ok || !pt.ok) return null;
    return (amountIn * pf.microUsd * 10n ** BigInt(to.decimals)) / (pt.microUsd * 10n ** BigInt(from.decimals));
  }

  async route(from: Token, to: Token, amountIn: bigint): Promise<Route | null> {
    if (to.class !== "usd-stable") return null;
    const now = this.clock().getTime();
    const fair = await this.oracleValue(from, to, amountIn);
    if (fair === null || fair <= 0n) return null;

    const rpc = this.rpcs[from.chain];
    if (from.chain === to.chain && rpc && QUOTER_V2[from.chain]) {
      const q = await quoteExactIn(rpc, from.chain, from, to, amountIn).catch(() => null);
      if (q) {
        if (q.amountOut * 10_000n > fair * BigInt(10_000 + this.premium)) return null; // pool far above the oracle: suspect
        const impact = q.amountOut >= fair ? 0 : Number(((fair - q.amountOut) * 10_000n) / fair);
        return { amountIn, expectedOut: q.amountOut, priceImpactBps: impact, crossChain: false, validUntil: new Date(now + this.ttl * 1000), source: "pool" };
      }
    }
    // No pool on this chain, or another chain: oracle price less a conversion margin.
    const expectedOut = (fair * BigInt(10_000 - this.margin)) / 10_000n;
    return { amountIn, expectedOut, priceImpactBps: this.margin, crossChain: from.chain !== to.chain, validUntil: new Date(now + this.ttl * 2 * 1000), source: "oracle" };
  }
}

export { oracleAsset, settlementAsset };
