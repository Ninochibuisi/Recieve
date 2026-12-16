/**
 * Turning "the merchant must receive X of the settlement asset" into "the
 * customer pays Y of the token they hold".
 *
 * The merchant's amount is a hard floor (`minOut`): the router contract
 * reverts in wallet mode if the conversion would deliver less, and the
 * customer is asked for a small buffer to cover price movement. Anything the
 * buffer did not need goes back to the customer.
 */
import { BPS, assertBps, ceilDiv, centsToUnits, mulBpsFloor, type Cents } from "./amounts.js";
import { isSameToken, type Token } from "./catalog.js";

/** A route from a conversion source for a given input amount. */
export type Route = {
  amountIn: bigint;
  expectedOut: bigint;
  priceImpactBps: number;
  /** Route moves value between chains (bridge or treasury inventory). */
  crossChain: boolean;
  validUntil: Date;
  /** Where the price came from: a live exchange pool, or the oracles less a margin. */
  source?: "pool" | "oracle";
};

export type QuoteRequest = {
  payToken: Token;
  settlementToken: Token;
  /** What must arrive in settlement units, fee included. */
  requiredOut: bigint;
  /** Omitted only when the customer pays in the settlement asset itself. */
  route?: Route | undefined;
  slippageBps: number;
  maxPriceImpactBps: number;
  ttlSeconds: number;
  now: Date;
};

export type Quote = {
  payToken: Token;
  settlementToken: Token;
  /** Exact amount the customer is asked to pay, in pay-token base units. */
  payAmount: bigint;
  /** Hard floor in settlement base units. */
  minOut: bigint;
  direct: boolean;
  crossChain: boolean;
  expiresAt: Date;
};

export type QuoteRejection = "no_route" | "route_expired" | "price_impact_too_high" | "invalid_route";

export type QuoteResult = { ok: true; quote: Quote } | { ok: false; reason: QuoteRejection };

export function buildQuote(req: QuoteRequest): QuoteResult {
  assertBps(req.slippageBps, "slippage");
  assertBps(req.maxPriceImpactBps, "price impact");
  if (req.requiredOut <= 0n) throw new RangeError("required amount must be more than zero");
  if (!Number.isInteger(req.ttlSeconds) || req.ttlSeconds <= 0 || req.ttlSeconds > 1_800) throw new RangeError("quote lifetime must be 1 to 1800 seconds");
  const ttlEnd = new Date(req.now.getTime() + req.ttlSeconds * 1000);

  if (isSameToken(req.payToken, req.settlementToken)) {
    return {
      ok: true,
      quote: { payToken: req.payToken, settlementToken: req.settlementToken, payAmount: req.requiredOut, minOut: req.requiredOut, direct: true, crossChain: false, expiresAt: ttlEnd },
    };
  }
  const r = req.route;
  if (!r) return { ok: false, reason: "no_route" };
  if (r.amountIn <= 0n || r.expectedOut <= 0n || !Number.isInteger(r.priceImpactBps) || r.priceImpactBps < 0) return { ok: false, reason: "invalid_route" };
  if (r.validUntil <= req.now) return { ok: false, reason: "route_expired" };
  if (r.priceImpactBps > req.maxPriceImpactBps) return { ok: false, reason: "price_impact_too_high" };

  // Scale the route to the required output, then add the slippage buffer.
  // Rounded up at each step so the customer is never asked for too little.
  const payAmount = ceilDiv(r.amountIn * req.requiredOut * (BPS + BigInt(req.slippageBps)), r.expectedOut * BPS);
  const expiresAt = r.validUntil < ttlEnd ? r.validUntil : ttlEnd;
  return {
    ok: true,
    quote: { payToken: req.payToken, settlementToken: req.settlementToken, payAmount, minOut: req.requiredOut, direct: false, crossChain: r.crossChain, expiresAt },
  };
}

export type FeeSplit = { gross: bigint; fee: bigint; merchant: bigint };

/**
 * Recievr's fee: 1% of what the merchant receives. The same percentage is fixed
 * in the payment contracts' code (FEE_BPS), so it can't drift: a test checks
 * the two match.
 */
export const FEE_BPS = 100;

/**
 * The smallest fee on a payment Recievr pays out itself: 25 cents. Payments
 * under $25 pay this instead of 1%. Payments the contracts pay out (a wallet
 * payment through the router, a one-time forwarder) pay the contract's flat 1%.
 */
export const FEE_MIN_CENTS = 25;

/** The minimum fee in a settlement token's base units: dollar stablecoins only, nothing for any other token. */
export function minFeeUnits(token: Pick<Token, "class" | "decimals">, cents: number = FEE_MIN_CENTS): bigint {
  if (token.class !== "usd-stable" || cents <= 0) return 0n;
  return centsToUnits(cents, token.decimals);
}

/** Recievr's fee for a dollar price in cents: the percentage or the minimum, whichever is more, never more than the price. */
export function feeCents(amountCents: number, feeBps: number, minCents = 0): number {
  return Math.min(amountCents, Math.max(Math.floor((amountCents * feeBps) / 10_000), minCents));
}

/**
 * Recievr's fee is taken from the settlement amount, rounded down: the
 * percentage, or `minFee` (base units) when that is more, and never more than
 * the whole amount.
 */
export function splitFee(gross: bigint, feeBps: number, minFee = 0n): FeeSplit {
  if (gross < 0n) throw new RangeError("negative amount");
  if (minFee < 0n) throw new RangeError("negative minimum fee");
  let fee = mulBpsFloor(gross, feeBps);
  if (fee < minFee) fee = minFee;
  if (fee > gross) fee = gross;
  return { gross, fee, merchant: gross - fee };
}

/** Settlement amount for a dollar price, in the settlement stablecoin's base units. */
export function requiredSettlement(amountCents: Cents, settlementToken: Token): bigint {
  if (settlementToken.class !== "usd-stable") throw new RangeError("settlement asset must be a dollar stablecoin");
  return centsToUnits(amountCents, settlementToken.decimals);
}

export function isQuoteLive(q: Quote, now: Date): boolean {
  return now < q.expiresAt;
}
