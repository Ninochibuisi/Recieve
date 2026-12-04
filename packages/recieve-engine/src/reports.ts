/**
 * Customer reports and feedback.
 *
 * A report is a request to look, never an instruction. The only thing a
 * customer supplies that reaches the chain is a transaction ID; the engine
 * reads that transaction itself, keeps only transfers into this checkout's
 * own address, and hands them to the same path the watcher uses, where every
 * normal check applies (coin, amount, depth, reorgs, screening). So a report
 * can make us notice a payment sooner. It can't credit one that isn't there,
 * claim another order's payment, or learn anything about other orders.
 *
 * Whatever can't be settled automatically goes to a person.
 */
import { CHAINS, type ChainId, type DepositTransfer } from "@recieve/core";

export const REPORT_CATEGORIES = ["not_showing", "wrong_amount", "wrong_coin", "other"] as const;
export type ReportCategory = (typeof REPORT_CATEGORIES)[number];

export type ReportOutcome =
  | "complete" // this checkout is already paid
  | "found" // we found the payment and are confirming it
  | "already_seen" // we already had it
  | "not_yet_visible" // the network doesn't show that transaction yet
  | "not_to_this_order" // it exists but paid nothing to this checkout's address
  | "wrong_coin" // it reached this address in a coin the checkout didn't ask for
  | "wrong_network" // it reached this address on another network
  | "status" // no transaction ID: here's where things stand
  | "needs_person"; // passed to a person

export type Report = {
  id: string;
  at: Date;
  category: ReportCategory;
  txHash?: string;
  chain?: ChainId;
  outcome: ReportOutcome;
  /** A person needs to look at this. */
  escalated: boolean;
  /** The customer's own words, if any. Stored encrypted with the session; never sent to anyone but staff. */
  message?: string;
  /** An email to reach the customer, if they gave one. Same rules as message. */
  contact?: string;
  resolved?: { at: Date; by: string; note: string };
};

export type Feedback = { rating: 1 | 2 | 3 | 4 | 5; comment?: string; at: Date };

/** Per checkout: automatic checks, and how many times a customer can ask for a person. */
export const REPORT_LIMITS = Object.freeze({ total: 12, escalations: 3, burst: 4, perSecond: 1 / 600, recheckMs: 60_000 });

/** Transaction IDs look like this on the networks we support. Anything else is refused before any lookup. */
export function isTxId(chain: ChainId, id: string): boolean {
  const fam = CHAINS[chain].family;
  if (fam === "evm") return /^0x[0-9a-fA-F]{64}$/.test(id);
  if (fam === "tron" || fam === "utxo") return /^[0-9a-fA-F]{64}$/.test(id);
  return /^[1-9A-HJ-NP-Za-km-z]{43,90}$/.test(id);
}

export const normalizeTx = (chain: ChainId, id: string) => (CHAINS[chain].family === "evm" || /^[0-9a-fA-F]{64}$/.test(id) ? id.toLowerCase() : id);

/** A loose, safe check: one @, no spaces or angle brackets, a dot in the domain. */
export const isEmail = (s: string) => s.length <= 120 && /^[^\s@<>"']{1,64}@[^\s@<>"']+\.[^\s@<>"']{2,}$/.test(s);

/** Strips control characters and trims; the dashboard shows it as plain text. */
export const cleanText = (s: string, max: number) => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f‪-‮⁦-⁩]/g, "").trim().slice(0, max);

/** A transaction read by our own lookup. */
export type LookedUp = DepositTransfer & { to: string };

/** What the customer is told. Plain words, about this checkout only. */
export function reportAnswer(outcome: ReportOutcome, ctx: { merchant: string; chainName?: string; otherChainName?: string; state: string }): { title: string; body: string } {
  const on = ctx.chainName ? ` on ${ctx.chainName}` : "";
  switch (outcome) {
    case "complete":
      return { title: "This payment is complete", body: `${ctx.merchant} has it. Your receipt is on this page.` };
    case "found":
      return { title: "We found your payment", body: "It's confirming now. This page updates on its own." };
    case "already_seen":
      return { title: "We already have this payment", body: ctx.state === "confirming" ? "It's confirming now. This page updates on its own." : "This page shows where it stands." };
    case "not_yet_visible":
      return { title: "We can't see that transaction yet", body: `If you just sent it, give it a minute and check again. Make sure it was sent${on}.` };
    case "not_to_this_order":
      return { title: "That transaction didn't pay this order", body: `It didn't send anything to this checkout's address${on}. Check the address in your wallet or exchange history.` };
    case "wrong_coin":
      return { title: "It arrived in a different coin", body: `This checkout asked for another coin. Our team has your report and will work with ${ctx.merchant} on returning or crediting it.` };
    case "wrong_network":
      return { title: "It was sent on another network", body: `It reached this address on ${ctx.otherChainName ?? "another network"}, not${on.replace(" on", "")}. Our team has your report and will look into recovering it.` };
    case "status":
      return ctx.state === "awaiting_payment" || ctx.state === "open"
        ? { title: "We're still waiting for your payment", body: `Nothing has arrived at this checkout's address${on} yet. If you've sent it, add the transaction ID so we can check it now.` }
        : { title: "Thanks for telling us", body: "This page shows where your payment stands, and it updates on its own." };
    case "needs_person":
      return { title: "A person will look at this", body: `We've passed it to our team. They check it against the network and work it out with ${ctx.merchant}.` };
  }
}
