/**
 * Live prices, entirely from the chain.
 *
 * Each asset is priced from every verified Chainlink feed for it (on
 * different chains, read through different nodes) and, for assets that
 * trade on Uniswap, from a live pool quote. Recievr's aggregatePrice then
 * takes the median and refuses when fewer than two sources answer or when
 * they disagree by more than 1.5%: one bad source can't set a price.
 */
import { aggregatePrice, settlementAsset, type ChainId, type PricePoint, type PriceResult, type PriceRules, type Token } from "@recievr/core";
import { FeedError, readFeed, verifyFeed } from "./chainlink.js";
import { FEED_CANDIDATES, type FeedCandidate } from "./feeds.js";
import type { JsonRpc } from "./rpc.js";
import { quoteExactIn } from "./uniswap.js";

/** Which oracle asset prices a token ("WETH" trades as "ETH"). */
export function oracleAsset(symbol: string): string {
  const map: Record<string, string> = { WETH: "ETH", WBTC: "BTC", cbBTC: "BTC", WAVAX: "AVAX", WBNB: "BNB", MATIC: "POL" };
  return map[symbol] ?? symbol;
}

/** Chains where a live DEX quote against USDC adds an independent price source. */
const DEX_SOURCE_CHAINS: ChainId[] = ["arbitrum", "base"];

export type LivePrice = PriceResult & { sourceNames: string[] };

export type LivePriceOptions = { cacheMs?: number; rules?: Partial<PriceRules>; clock?: () => Date };

export class LivePrices {
  private feeds: FeedCandidate[] = [];
  private readonly cache = new Map<string, { at: number; result: LivePrice }>();
  readonly dropped: string[] = [];
  private readonly cacheMs: number;
  private readonly rules: PriceRules;
  private readonly clock: () => Date;

  constructor(
    private readonly rpcs: Partial<Record<ChainId, JsonRpc>>,
    opts: LivePriceOptions = {},
  ) {
    this.cacheMs = opts.cacheMs ?? 15_000;
    this.rules = { maxAgeMs: 60_000, minSources: 2, maxSpreadBps: 150, ...opts.rules };
    this.clock = opts.clock ?? (() => new Date());
  }

  /** Proves every candidate feed on chain. Unproven feeds are dropped, never used. */
  async init(candidates: readonly FeedCandidate[] = FEED_CANDIDATES): Promise<{ verified: number; dropped: string[] }> {
    const checks = await Promise.all(
      candidates.map(async (f) => {
        const rpc = this.rpcs[f.chain];
        if (!rpc) return { f, ok: false, why: "no node for this chain" };
        try {
          await verifyFeed(rpc, f);
          return { f, ok: true, why: "" };
        } catch (err) {
          return { f, ok: false, why: (err as Error).message };
        }
      }),
    );
    this.feeds = checks.filter((c) => c.ok).map((c) => c.f);
    for (const c of checks) if (!c.ok) this.dropped.push(`${c.f.asset} on ${c.f.chain}: ${c.why}`);
    return { verified: this.feeds.length, dropped: this.dropped };
  }

  assets(): string[] {
    return [...new Set(this.feeds.map((f) => f.asset))];
  }

  /** Price of one whole unit of `asset`, in micro-dollars, or a refusal. */
  async price(asset: string): Promise<LivePrice> {
    const key = oracleAsset(asset);
    const hit = this.cache.get(key);
    const now = this.clock();
    if (hit && now.getTime() - hit.at < this.cacheMs) return hit.result;

    const points: PricePoint[] = [];
    const names: string[] = [];
    await Promise.all(
      this.feeds
        .filter((f) => f.asset === key)
        .map(async (f) => {
          // A node hiccup gets one retry; a bad reading (stale, negative) never does.
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              const r = await readFeed(this.rpcs[f.chain] as JsonRpc, f, now);
              points.push({ source: `oracle:${f.chain}`, microUsd: r.microUsd, at: now });
              names.push(`oracle on ${f.chain}`);
              return;
            } catch (err) {
              if (err instanceof FeedError) return void names.push(`oracle on ${f.chain} refused: ${err.message}`);
              if (attempt === 1) names.push(`oracle on ${f.chain} unreachable`);
              else await new Promise((r) => setTimeout(r, 250));
            }
          }
        }),
    );
    // A live pool quote as a further, independent source for traded assets.
    if (key !== "USDC") {
      for (const chain of DEX_SOURCE_CHAINS) {
        const dex = await this.dexPrice(key, chain).catch(() => null);
        if (dex) {
          points.push({ source: `pool:${chain}`, microUsd: dex, at: now });
          names.push(`exchange pool on ${chain}`);
          break;
        }
      }
    }
    const result: LivePrice = { ...aggregatePrice(points, now, this.rules), sourceNames: names };
    if (result.ok) this.cache.set(key, { at: now.getTime(), result });
    return result;
  }

  /** USD price implied by swapping one unit into USDC on `chain`, valued with the USDC oracle. */
  private async dexPrice(asset: string, chain: ChainId): Promise<bigint | null> {
    const rpc = this.rpcs[chain];
    if (!rpc) return null;
    const { VERIFIED_TOKENS, NATIVE, CHAINS } = await import("@recievr/core");
    const token = VERIFIED_TOKENS.find((t) => t.chain === chain && oracleAsset(t.symbol) === asset && (t.class !== "usd-stable" || asset !== "USDC"));
    const native = CHAINS[chain].nativeSymbol === asset ? VERIFIED_TOKENS.find((t) => t.chain === chain && t.address === NATIVE) : undefined;
    const from: Token | undefined = native ?? token;
    if (!from) return null;
    const usdc = settlementAsset(chain, "USDC");
    // Quote a modest size so the reading reflects the pool price, not slippage.
    const unit = 10n ** BigInt(from.decimals);
    const amountIn = from.decimals >= 2 ? unit / 10n : unit;
    const q = await quoteExactIn(rpc, chain, from, usdc, amountIn);
    if (!q) return null;
    const usdcFeed = this.feeds.find((f) => f.asset === "USDC" && f.chain === chain);
    const usdcPrice = usdcFeed ? (await readFeed(rpc, usdcFeed, this.clock())).microUsd : 1_000_000n;
    // amountOut is USDC (6 decimals) for amountIn; scale to one whole unit.
    return (q.amountOut * (unit / amountIn) * usdcPrice) / 1_000_000n;
  }
}
