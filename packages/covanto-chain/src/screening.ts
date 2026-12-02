/** Token facts for the policy: verified catalog membership and live stablecoin parity from the oracles. */
import { findVerified, parityDeviationBps, type ChainId, type TokenFacts, type TokenScreeningPort } from "@covanto/core";
import type { LivePrices } from "./prices.js";

export class CatalogScreening implements TokenScreeningPort {
  constructor(private readonly prices: LivePrices) {}

  async facts(chain: ChainId, address: string): Promise<TokenFacts | null> {
    const token = findVerified(chain, address);
    if (!token) return null; // unlisted tokens need liquidity and contract checks: not offered yet
    const price = await this.prices.price(token.symbol);
    const f: TokenFacts = {
      token,
      verified: true,
      blocklisted: false,
      feeOnTransfer: false,
      rebasing: false,
      agreeingPriceSources: price.ok ? price.sources : 0,
      liquidityCents: 0,
    };
    if (token.class === "usd-stable" && price.ok) f.parityDeviationBps = parityDeviationBps(price.microUsd);
    return f;
  }
}
