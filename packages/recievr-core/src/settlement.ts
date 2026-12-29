/**
 * Deposit mode only: after a session is paid, Recievr converts what arrived
 * and forwards the result to the merchant's settlement address.
 *
 * Recievr plans the transfer; the signer service decides whether to sign it
 * against its own policy (allow-listed destinations, caps) and is the only
 * component with keys. A forward is finished when the chain shows the
 * transfer to the merchant at confirmation depth, not when the signer says
 * it broadcast.
 */
import { isLookalike, isValidPayoutAddress, sameAddress } from "./address.js";
import { chain, type ChainId } from "./catalog.js";
import { splitFee } from "./quote.js";

/** A new or changed settlement address cannot receive funds for this long. */
export const SETTLEMENT_LOCK_MS = 24 * 60 * 60 * 1000;

export type SettlementAddress = {
  chain: ChainId;
  token: string;
  address: string;
  /** When the merchant confirmed it (email plus two-factor). */
  confirmedAt: Date;
  /**
   * The merchant confirmed receiving a small test transfer. Required on
   * networks whose addresses carry no checksum (Solana), where a typo can
   * still be a valid address.
   */
  testTransferConfirmed?: boolean;
  /**
   * Two independent providers showed this address as a wallet already in use when it was saved. A typo lands on an
   * unused address, never on somebody's wallet, so this answers the same question as a test transfer.
   */
  walletSeen?: boolean;
};

export class SettlementError extends Error {
  readonly code: "ADDRESS_LOCKED" | "INVALID_ADDRESS" | "NOTHING_TO_FORWARD" | "TEST_TRANSFER_NEEDED";
  constructor(code: SettlementError["code"], message: string) {
    super(message);
    this.name = "SettlementError";
    this.code = code;
  }
}

export function settlementUnlocksAt(a: SettlementAddress): Date {
  return new Date(a.confirmedAt.getTime() + SETTLEMENT_LOCK_MS);
}

export function needsTestTransfer(a: SettlementAddress): boolean {
  return !chain(a.chain).checksummedAddresses && !a.testTransferConfirmed && !a.walletSeen;
}

export function canForwardTo(a: SettlementAddress, now: Date): boolean {
  return isValidPayoutAddress(a.chain, a.address) && now >= settlementUnlocksAt(a) && !needsTestTransfer(a);
}

export type AddressChangeIssue = "invalid" | "lookalike_of_known" | "same_as_current";

/**
 * Checks a new payout address before it is accepted. A new address that
 * shares its first and last characters with one the merchant already uses or
 * has been paid from is the address-poisoning pattern, and is refused
 * outright rather than warned about.
 */
export function reviewSettlementChange(current: SettlementAddress | null, chainId: ChainId, next: string, knownAddresses: readonly string[]): AddressChangeIssue[] {
  const issues: AddressChangeIssue[] = [];
  if (!isValidPayoutAddress(chainId, next)) issues.push("invalid");
  if (current && current.chain === chainId && sameAddress(chainId, current.address, next)) issues.push("same_as_current");
  const known = current && current.chain === chainId ? [current.address, ...knownAddresses] : knownAddresses;
  if (known.some((k) => isLookalike(chainId, next, k))) issues.push("lookalike_of_known");
  return issues;
}

export type ForwardPlan = {
  /** Stable per session, so a retry can never send twice. */
  idempotencyKey: string;
  chain: ChainId;
  token: string;
  to: string;
  merchantAmount: bigint;
  feeAmount: bigint;
  /**
   * The company's own wallet the funds leave from, and its index on the
   * signer's wallet branch. The signer derives that index itself and refuses
   * the plan if the two don't match. Absent: Recievr's shared wallet.
   */
  from?: string;
  vault?: number;
};

export function planForward(sessionId: string, dest: SettlementAddress, realizedOut: bigint, feeBps: number, now: Date): ForwardPlan {
  if (!isValidPayoutAddress(dest.chain, dest.address)) throw new SettlementError("INVALID_ADDRESS", "settlement address fails validation");
  if (needsTestTransfer(dest)) throw new SettlementError("TEST_TRANSFER_NEEDED", "confirm a test transfer to this address first");
  if (!canForwardTo(dest, now)) throw new SettlementError("ADDRESS_LOCKED", `settlement address is locked until ${settlementUnlocksAt(dest).toISOString()}`);
  const split = splitFee(realizedOut, feeBps);
  if (split.merchant <= 0n) throw new SettlementError("NOTHING_TO_FORWARD", "nothing left to forward after the fee");
  return { idempotencyKey: `forward:${sessionId}`, chain: dest.chain, token: dest.token, to: dest.address, merchantAmount: split.merchant, feeAmount: split.fee };
}

export type ChainTransfer = {
  chain: ChainId;
  txHash: string;
  logIndex: number;
  token: string;
  from: string;
  to: string;
  amount: bigint;
  depth: number;
  canonical: boolean;
  succeeded: boolean;
};

/**
 * Is the forward actually on chain, to the right place, deep enough?
 * Only transactions the signer broadcast for this plan, sent from the hot
 * wallet, count; an unrelated transfer to the merchant for the same amount
 * (another session's forward, a customer paying them directly) does not.
 */
export function evaluateForward(
  plan: ForwardPlan,
  hotWallet: string,
  broadcastTxHashes: readonly string[],
  transfers: readonly ChainTransfer[],
): "pending" | "confirming" | "settled" {
  const c = chain(plan.chain);
  const ours = new Set(broadcastTxHashes.map((h) => h.toLowerCase()));
  let seen = false;
  for (const t of transfers) {
    if (t.chain !== plan.chain || !t.canonical || !t.succeeded) continue;
    if (!ours.has(t.txHash.toLowerCase()) || !sameAddress(plan.chain, t.from, hotWallet)) continue;
    if (!sameAddress(plan.chain, t.token, plan.token) || !sameAddress(plan.chain, t.to, plan.to)) continue;
    if (t.amount < plan.merchantAmount) continue;
    if (t.depth >= c.confirmations) return "settled";
    seen = true;
  }
  return seen ? "confirming" : "pending";
}
