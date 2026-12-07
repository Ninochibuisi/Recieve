/**
 * Deciding whether a checkout is paid, from chain events only.
 *
 * Every decision here is made from what the chain watcher saw: a log at a
 * given depth on a canonical block. A status field, a webhook from a
 * conversion venue or a customer's "I paid" button is never enough.
 */
import { keccak_256 } from "@noble/hashes/sha3";
import { unitsToCentsFloor, type Cents } from "./amounts.js";
import { isLookalike, sameAddress } from "./address.js";
import { chain, confirmationsFor, findVerified, type ChainId } from "./catalog.js";

/** 32-byte on-chain reference for a session, so a payment names exactly one checkout. */
export function sessionRef(sessionId: string): string {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(sessionId)) throw new RangeError("invalid session id");
  return "0x" + Buffer.from(keccak_256(new TextEncoder().encode(`recieve:session:${sessionId}`))).toString("hex");
}

type Observed = {
  txHash: string;
  /** Log index (EVM, Tron), instruction index (Solana) or output index (UTXO). */
  logIndex: number;
  /** Blocks on top of the block holding the log; 0 when unconfirmed. */
  depth: number;
  /** False once the watcher sees the block was orphaned. */
  canonical: boolean;
};

const key = (o: Observed): string => `${o.txHash.toLowerCase()}:${o.logIndex}`;

function dedupe<T extends Observed>(items: readonly T[]): T[] {
  const m = new Map<string, T>();
  for (const i of items) m.set(key(i), i);
  return [...m.values()];
}

/* ------------------------------------------------------------------ */
/* Wallet mode: the Recieve router pays the merchant directly.         */
/* ------------------------------------------------------------------ */

/** `Paid(ref, payer, merchant, token, merchantAmount, feeAmount)` emitted by the router contract. */
export type RouterPaidEvent = Observed & {
  chain: ChainId;
  /** Contract that emitted the log. Anyone can emit a look-alike event. */
  emitter: string;
  ref: string;
  payer: string;
  merchant: string;
  token: string;
  merchantAmount: bigint;
  feeAmount: bigint;
  /** The transaction succeeded. A reverted transaction's logs are discarded. */
  succeeded: boolean;
};

export type WalletExpectation = {
  chain: ChainId;
  router: string;
  ref: string;
  merchant: string;
  token: string;
  merchantAmount: bigint;
  feeAmount: bigint;
  expiresAt: Date;
};

export type IgnoredReason = "failed_tx" | "wrong_chain" | "wrong_emitter" | "wrong_reference" | "wrong_merchant" | "wrong_token" | "short" | "orphaned";

export type WalletEvaluation = {
  status: "awaiting" | "confirming" | "paid" | "expired" | "reorged";
  /** The event that settled the session, once paid. */
  payment?: RouterPaidEvent;
  /** Further valid payments for the same session: refund these. */
  duplicates: RouterPaidEvent[];
  ignored: { event: RouterPaidEvent; reason: IgnoredReason }[];
};

export function evaluateWalletPayment(
  exp: WalletExpectation,
  events: readonly RouterPaidEvent[],
  now: Date,
  previous?: WalletEvaluation["status"],
): WalletEvaluation {
  const c = chain(exp.chain);
  const ignored: WalletEvaluation["ignored"] = [];
  const confirmed: RouterPaidEvent[] = [];
  let pending = false;
  for (const e of dedupe(events)) {
    let reason: IgnoredReason | undefined;
    if (!e.succeeded) reason = "failed_tx";
    else if (e.chain !== exp.chain) reason = "wrong_chain";
    else if (!sameAddress(exp.chain, e.emitter, exp.router)) reason = "wrong_emitter";
    else if (e.ref.toLowerCase() !== exp.ref.toLowerCase()) reason = "wrong_reference";
    else if (!sameAddress(exp.chain, e.merchant, exp.merchant)) reason = "wrong_merchant";
    else if (!sameAddress(exp.chain, e.token, exp.token)) reason = "wrong_token";
    else if (e.merchantAmount < exp.merchantAmount || e.feeAmount < exp.feeAmount) reason = "short";
    else if (!e.canonical) reason = "orphaned";
    if (reason) {
      ignored.push({ event: e, reason });
      continue;
    }
    if (e.depth >= c.confirmations) confirmed.push(e);
    else pending = true;
  }
  confirmed.sort((a, b) => b.depth - a.depth || key(a).localeCompare(key(b)));
  const [payment, ...duplicates] = confirmed;
  if (payment) return { status: "paid", payment, duplicates, ignored };
  let status: WalletEvaluation["status"];
  if (previous === "paid") status = "reorged";
  else if (pending) status = "confirming";
  // The router enforces the deadline, so nothing new can land after expiry.
  else status = now < exp.expiresAt ? "awaiting" : "expired";
  return { status, duplicates: [], ignored };
}

/* ------------------------------------------------------------------ */
/* Deposit mode: the customer sends to a one-time Recieve address.     */
/* ------------------------------------------------------------------ */

export type DepositTransfer = Observed & {
  /** Token contract or mint, or "native". Matched by address, never by symbol. */
  token: string;
  amount: bigint;
  /** Every sending address (all inputs for Bitcoin-style chains). */
  senders: string[];
  /**
   * The transaction succeeded AND the exact call, instruction or log that
   * moved value succeeded. Fake-deposit attacks hide a failed inner transfer
   * inside a successful outer transaction; the watcher must report the inner
   * result, and anything not proven successful is ignored here.
   */
  succeeded: boolean;
  /** When the watcher first saw it. Decides whether the locked quote applies. */
  seenAt: Date;
};

export type LockedQuote = { token: string; payAmount: bigint; expiresAt: Date };

export type DepositExpectation = {
  chain: ChainId;
  amountCents: Cents;
  /** Accept up to this many cents short, to absorb exchange withdrawal fees. */
  toleranceCents: Cents;
  expiresAt: Date;
  quote?: LockedQuote | undefined;
};

export type DepositContext = {
  /** Senders that screening flagged. Their funds are held, never credited. */
  flaggedSenders: ReadonlySet<string>;
  /** Dollar stablecoins currently within parity. Off-parity ones are priced at conversion. */
  stableAtParity: (token: string) => boolean;
  /**
   * Addresses this deposit address has dealt with legitimately (Recieve's own
   * sweep and hot wallets). A transfer from a look-alike of one of these is a
   * poisoning attempt and is set aside.
   */
  trusted?: readonly string[];
  /** Transfers worth less than this many cents (at the locked or par rate) are dust. */
  dustCents?: Cents;
};

export type DepositStatus =
  | "awaiting" // nothing seen
  | "seen" // something arrived and is confirming
  | "paid" // confirmed value covers the price
  | "pending_conversion" // confirmed funds that can only be valued by converting them
  | "held" // funds from a flagged sender, waiting on review
  | "underpaid" // window closed short
  | "expired" // window closed, nothing arrived
  | "reorged"; // was paid, a counted transfer left the chain

export type DepositEvaluation = {
  status: DepositStatus;
  /** Depth this payment needs (larger payments wait longer). */
  requiredConfirmations: number;
  valuedCents: Cents;
  overpaidCents: Cents;
  pendingCount: number;
  /** Highest depth among pending transfers, for progress on screen. */
  pendingDepth: number;
  /** Confirmed verified tokens without a locked price; convert, then decide on the result. */
  unpriced: DepositTransfer[];
  held: DepositTransfer[];
  /** Tokens outside the verified list. Never converted automatically. */
  unsupported: DepositTransfer[];
  /** Failed transfers, dust and look-alike senders. Never counted. */
  rejected: { transfer: DepositTransfer; reason: "failed" | "dust" | "lookalike_sender" }[];
};

export function evaluateDeposit(exp: DepositExpectation, transfers: readonly DepositTransfer[], now: Date, ctx: DepositContext, previous?: DepositStatus): DepositEvaluation {
  const need = confirmationsFor(exp.chain, exp.amountCents);
  let valued = 0;
  let pendingCount = 0;
  let pendingDepth = 0;
  const unpriced: DepositTransfer[] = [];
  const held: DepositTransfer[] = [];
  const unsupported: DepositTransfer[] = [];
  const rejected: DepositEvaluation["rejected"] = [];
  const flagged = (a: string) => [...ctx.flaggedSenders].some((f) => sameAddress(exp.chain, f, a));
  const lookalike = (a: string) => (ctx.trusted ?? []).some((t) => isLookalike(exp.chain, a, t));
  const dust = ctx.dustCents ?? 0;
  const q = exp.quote;

  for (const tr of dedupe(transfers)) {
    if (!tr.canonical || tr.amount <= 0n) continue;
    if (!tr.succeeded) {
      rejected.push({ transfer: tr, reason: "failed" });
      continue;
    }
    const token = findVerified(exp.chain, tr.token);
    if (!token) {
      unsupported.push(tr);
      continue;
    }
    if (tr.senders.some(lookalike)) {
      rejected.push({ transfer: tr, reason: "lookalike_sender" });
      continue;
    }
    if (tr.senders.some(flagged)) {
      held.push(tr);
      continue;
    }
    const locked = q && sameAddress(exp.chain, q.token, tr.token) && tr.seenAt <= q.expiresAt;
    const atPar = token.class === "usd-stable" && ctx.stableAtParity(tr.token);
    // A dollar coin off its peg is worth what converting it fetches, never a dollar, even inside a locked price.
    const offPeg = token.class === "usd-stable" && !atPar;
    const cents = offPeg ? null : locked ? Number((tr.amount * BigInt(exp.amountCents)) / q.payAmount) : atPar ? unitsToCentsFloor(tr.amount, token.decimals) : null;
    if (cents !== null && cents < dust) {
      rejected.push({ transfer: tr, reason: "dust" });
      continue;
    }
    if (tr.depth < need) {
      pendingCount++;
      pendingDepth = Math.max(pendingDepth, tr.depth);
      continue;
    }
    if (cents !== null) valued += cents;
    else unpriced.push(tr);
  }

  const covered = valued >= exp.amountCents - exp.toleranceCents;
  const overpaidCents = Math.max(0, valued - exp.amountCents);
  let status: DepositStatus;
  if (covered) status = "paid";
  else if (previous === "paid") status = "reorged";
  else if (unpriced.length > 0) status = "pending_conversion";
  else if (held.length > 0) status = "held";
  else if (pendingCount > 0) status = "seen";
  else if (now < exp.expiresAt) status = valued > 0 ? "seen" : "awaiting";
  else status = valued > 0 ? "underpaid" : "expired";
  return { status, requiredConfirmations: need, valuedCents: valued, overpaidCents, pendingCount, pendingDepth, unpriced, held, unsupported, rejected };
}
