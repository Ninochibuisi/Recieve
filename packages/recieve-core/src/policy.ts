/**
 * Which tokens a customer may pay with.
 *
 * "Any token" means any token that can be priced and converted safely, not
 * literally anything with a contract. Tokens with no liquidity, fees on
 * transfer, rebasing balances or a place on a blocklist are refused before
 * the customer is shown a price.
 */
import type { Cents } from "./amounts.js";
import { isTestnetToken, type Token } from "./catalog.js";

export type PaymentMode =
  | "wallet" // customer's own wallet swaps and pays the merchant in one transaction; Recieve holds nothing
  | "deposit"; // customer sends to a one-time Recieve address; Recieve converts and forwards

/** What the token screening port learned about a token, right now. */
export type TokenFacts = {
  token: Token;
  /** In VERIFIED_TOKENS. */
  verified: boolean;
  /** On a scam, exploit or sanctions blocklist. */
  blocklisted: boolean;
  /** Transfers deliver less than the amount sent. */
  feeOnTransfer: boolean;
  /** Balances change without transfers. */
  rebasing: boolean;
  /** Independent price sources that agree within tolerance. */
  agreeingPriceSources: number;
  /** Depth available to convert into the settlement asset, in cents. */
  liquidityCents: Cents;
  /** For dollar stablecoins: distance from $1.00 in basis points. */
  parityDeviationBps?: number;
};

export type TokenLimits = {
  /** Never accept an unverified token with less depth than this. */
  minLiquidityCents: Cents;
  /** Depth must be at least this many times the payment. */
  liquidityMultiple: number;
  minPriceSources: number;
  /** A stablecoin further than this from $1.00 is not accepted at par. */
  maxParityDeviationBps: number;
};

export const DEFAULT_TOKEN_LIMITS: TokenLimits = Object.freeze({
  minLiquidityCents: 25_000_000, // $250,000
  liquidityMultiple: 50,
  minPriceSources: 2,
  maxParityDeviationBps: 50,
});

export type TokenRejection =
  | "blocklisted"
  | "test_network_coin"
  | "not_verified_for_deposit"
  | "fee_on_transfer"
  | "rebasing"
  | "too_few_price_sources"
  | "not_enough_liquidity"
  | "stablecoin_off_parity";

export type TokenAssessment = { ok: true } | { ok: false; reasons: TokenRejection[] };

export function assessToken(facts: TokenFacts, mode: PaymentMode, amountCents: Cents, limits: TokenLimits = DEFAULT_TOKEN_LIMITS): TokenAssessment {
  const reasons: TokenRejection[] = [];
  if (facts.blocklisted) reasons.push("blocklisted");
  // A coin at a test-network address has no value. Never priced, whatever a feed says.
  if (isTestnetToken(facts.token.address)) reasons.push("test_network_coin");
  if (mode === "deposit" && !facts.verified) reasons.push("not_verified_for_deposit");
  if (facts.feeOnTransfer) reasons.push("fee_on_transfer");
  if (facts.rebasing) reasons.push("rebasing");
  if (facts.token.class === "usd-stable") {
    const dev = facts.parityDeviationBps;
    if (dev === undefined || Math.abs(dev) > limits.maxParityDeviationBps) reasons.push("stablecoin_off_parity");
  }
  if (!facts.verified) {
    if (facts.agreeingPriceSources < limits.minPriceSources) reasons.push("too_few_price_sources");
    const needed = Math.max(limits.minLiquidityCents, amountCents * limits.liquidityMultiple);
    if (facts.liquidityCents < needed) reasons.push("not_enough_liquidity");
  }
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

/** Plain-language reason for the checkout screen. */
export function rejectionMessage(r: TokenRejection): string {
  switch (r) {
    case "blocklisted":
      return "This token can't be accepted.";
    case "test_network_coin":
      return "This is a test coin with no value, so it can't be used to pay.";
    case "not_verified_for_deposit":
      return "This token can only be paid from a connected wallet.";
    case "fee_on_transfer":
    case "rebasing":
      return "This token changes amounts when it moves, so it can't be used to pay.";
    case "too_few_price_sources":
    case "not_enough_liquidity":
      return "There isn't enough trading in this token to price it safely right now.";
    case "stablecoin_off_parity":
      return "This stablecoin isn't holding its dollar value right now. Try another token.";
  }
}
