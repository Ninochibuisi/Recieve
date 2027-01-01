/**
 * Emailed receipts. The customer may leave an email address at checkout, and
 * only after agreeing to one plain promise: it is used to send the receipt for
 * this payment and nothing else.
 *
 * The address is kept only as long as that needs. It sits in the session
 * (encrypted at rest, like every record) until the payment is final, then
 * moves into one outbox entry, and is wiped from that entry as soon as the
 * receipt is sent or sending is given up. The session keeps a masked copy
 * ("a•••@example.com") so the checkout can show where the receipt went.
 */
import type { ChainId } from "@recievr/core";

/** What the customer agrees to, word for word, before an address is accepted. Shown on the checkout. */
export const RECEIPT_CONSENT =
  "Recievr uses this email only to send you the receipt for this payment. No marketing and no newsletters. It is deleted once the receipt is sent.";

/** Changes whenever RECEIPT_CONSENT does, so each session records which promise the customer saw. */
export const RECEIPT_CONSENT_VERSION = "2026-12-16";

/** Languages the checkout shows that promise in. The one the customer read is kept beside the version. */
export const CONSENT_LANGUAGES = ["en", "es", "pt", "fr"] as const;
export type ConsentLanguage = (typeof CONSENT_LANGUAGES)[number];

/** One email request per session, plus a couple of corrections. */
export const RECEIPT_LIMITS = { burst: 3, perSecond: 1 / 300 } as const;

/** What a session keeps about its emailed receipt. */
export type SessionReceipt = {
  /** The address, until the receipt is queued; then removed from the session. */
  email?: string;
  /** For showing back to the customer: first character and the domain. */
  masked: string;
  consentAt: Date;
  consentVersion: string;
  /** The receipt is in the outbox. */
  queuedAt?: Date;
  sentAt?: Date;
  /** Sending was given up after every retry. */
  failedAt?: Date;
};

/** Everything a receipt email shows. Amounts are already formatted for people. */
export type ReceiptMail = {
  to: string;
  receiptId: string;
  merchantName: string;
  merchantDomain: string;
  reference: string;
  amountCents: number;
  paidAt: Date;
  /** "49.00 USDC" and the network's name, when the customer paid with a token. */
  paidWith?: { amount: string; symbol: string; chainName: string };
  /** Paid by card. Which card is on the provider's own receipt; we never see it. */
  byCard?: true;
  txHash?: string;
  chain?: ChainId;
  testMode: boolean;
  /** Recievr's site with this project's referral code: the invitation at the bottom. Absent when the project turned it off. */
  invite?: string;
};

/** Sends receipt emails. Resolves true once the mail server accepted the message. */
export interface ReceiptPort {
  send(mail: ReceiptMail): Promise<boolean>;
}

/** "alex@example.com" becomes "a•••@example.com". */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  return at <= 0 ? "•••" : `${email[0]}•••${email.slice(at)}`;
}
