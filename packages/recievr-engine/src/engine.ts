/**
 * The Recievr engine: one place that moves every checkout from creation to
 * the merchant's payout, without a person in the loop.
 *
 *   createSession -> quote -> (chain events) -> paid -> convert -> forward -> settled
 *                                         \-> webhooks to the merchant at each milestone
 *
 * The engine decides; ports act. Chain watchers push events in, the signer
 * moves funds, the transport delivers webhooks. Every decision about money
 * comes from @recievr/core and from confirmed chain events, never from a flag
 * set by another component. State lives in memory here; the API service
 * swaps in a database behind the same shape.
 */
import { mergeMerchant } from "./merge.js";
import { checkDelivery, checkPage, checkProfile, cleanJpeg, IMAGE_ID, IMAGE_LIMITS, type Delivery, type SalePage, type ShopProfile } from "./offers.js";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  CHAINS,
  CHECKOUT_CHAINS,
  SAME_COIN_CHAINS,
  SAME_COIN_MAX_NETWORK_FEE_BPS, MIN_COUNTED_COIN, MAX_TRANSFERS_PER_CHECKOUT,
  SAME_COIN_MIN_CENTS,
  isCheckoutChain,
  NATIVE,
  SettlementError,
  allPublic,
  assessToken,
  buildQuote,
  canTransition,
  checkIdempotency,
  checkWebhookUrl,
  confirmationsFor,
  etaSeconds,
  evaluateDeposit,
  evaluateForward,
  evaluateWalletPayment,
  DEFAULT_TOKEN_LIMITS,
  findVerified,
  isValidAddress,
  hashClientToken,
  isDelivered,
  isSameToken,
  isValidPayoutAddress,
  issueApiKey,
  newClientToken,
  newWebhookSecret,
  reviewSettlementChange,
  nextWebhookAttempt,
  normalizeAddress,
  normalizeOrigin,
  parseApiKey,
  parseRestrictedKey,
  settlementUnlocksAt,
  RECEIVING_CHAINS,
  SETTLEMENT_ASSETS,
  SETTLEMENT_LOCK_MS,
  verifyRestrictedKey,
  issueRestrictedKey,
  API_SCOPES,
  type ApiScope,
  paymentUri,
  planForward,
  canForwardTo,
  needsTestTransfer,
  rejectionMessage,
  requestFingerprint,
  requiredSettlement,
  sameAddress,
  sessionRef,
  settlementAsset,
  signWebhook,
  splitFee,
  take,
  BoundedMap,
  transition,
  verifyApiKey,
  FEE_BPS,
  FEE_MIN_CENTS,
  formatUnits,
  feeCents,
  minFeeUnits,
  LIMITS,
  type AddressScreeningPort,
  type Bucket,
  type ChainId,
  type ChainTransfer,
  type DepositAddressPort,
  type DepositEvaluation,
  type DepositTransfer,
  type ForwardPlan,
  type PaymentMode,
  type RoutePort,
  type RouterPaidEvent,
  type SessionEvent,
  type SessionState,
  type SettlementAddress,
  type SignerPort,
  type Token,
  type TokenScreeningPort,
  type TunnelIntent,
  type TunnelPort,
  type VaultPort,
  type WebhookEvent,
  type WebhookEventType,
  isSignerPending,
} from "@recievr/core";
import { ConflictError, MemoryStore, encode, type EngineStore, type Outbox, type ApiRequestEntry } from "./store.js";
import { RECEIPT_CONSENT_VERSION, RECEIPT_LIMITS, maskEmail, type ConsentLanguage, type ReceiptMail, type ReceiptPort, type SessionReceipt } from "./receipts.js";
import { REPORT_LIMITS, cleanText, isEmail, isTxId, normalizeTx, reportAnswer, type Feedback, type LookedUp, type Report, type ReportCategory, type ReportOutcome } from "./reports.js";

/* ------------------------------------------------------------------ */
/* Ports and configuration                                             */
/* ------------------------------------------------------------------ */

export interface Clock {
  now(): Date;
}

export interface Random {
  /** Unguessable id with a prefix, e.g. "sess_...". */
  id(prefix: string): string;
  /** 0 to 1, for retry jitter. */
  float(): number;
}

export interface Resolver {
  resolve(host: string): Promise<string[]>;
}

export interface WebhookTransport {
  /**
   * POST to `url`, connecting to `pinnedIp` (already checked to be public).
   * Must not follow redirects. Returns the HTTP status, or 0 on network error.
   */
  post(url: URL, pinnedIp: string, headers: Record<string, string>, body: string): Promise<number>;
}

export type EnginePorts = {
  /**
   * Same-coin networks (Bitcoin): the coin's dollar price in millionths, from at least two live sources that
   * agree, or null when they don't. A checkout on such a network is refused without it.
   */
  coinPrice?: (symbol: string) => Promise<bigint | null>;
  /** Same-coin networks: how deep our own payout transaction is, as both data services agree. Null if unknown. */
  txDepth?: (chain: ChainId, txid: string) => Promise<{ depth: number } | null>;
  clock: Clock;
  random: Random;
  tokens: TokenScreeningPort;
  routes: RoutePort;
  screening: AddressScreeningPort;
  deposits: DepositAddressPort;
  signer: SignerPort;
  resolver: Resolver;
  webhooks: WebhookTransport;
  /**
   * Optional: a fresh settlement address for each payment, derived from the
   * merchant's own xpub, so nobody can add up its revenue by watching one
   * address. Without it, payments settle to the merchant's fixed address.
   */
  payTo?: (merchant: Merchant) => Promise<string>;
  /**
   * Checks a merchant's settlement xpub against the payout address they gave:
   * public only, and one of its first addresses must be that address. Returns
   * the key to store (the wallet's receiving branch), or null when the key
   * isn't that wallet's. Throws on a malformed or private key.
   */
  checkXpub?: (chain: ChainId, xpub: string, address: string) => string | null;
  /**
   * One wallet per company. Payments are converted into the company's own
   * wallet and paid out from it, so no two companies' money ever meets on
   * chain. Without it, every company shares the hot wallet.
   */
  vaults?: VaultPort;
  /**
   * Tunnel payments: one-time forwarder addresses whose contract can only pay
   * the merchant (and Recievr's fixed fee). Where a chain has a tunnel,
   * address payments use it and Recievr never holds the money.
   */
  tunnel?: TunnelPort;
  /**
   * Reads the token transfers inside one transaction, from our own nodes. Used
   * when a customer reports a payment we haven't seen. Resolves [] when the
   * network doesn't show it, null for a network it can't read; throws when
   * the nodes can't be reached.
   */
  txLookup?: (chain: ChainId, txHash: string) => Promise<LookedUp[] | null>;
  /**
   * Is this address a wallet that already exists on `chain`? For networks whose addresses have no typo check
   * (Solana): without it, or when it says no, nothing is ever paid to the address.
   */
  walletExists?: (chain: ChainId, address: string) => Promise<boolean>;
  /** Emailed receipts. Without it the checkout doesn't offer them. See receipts.ts. */
  receipts?: ReceiptPort;
  /** Is a local payment open, or already paid, for this checkout? While it is, nothing else may be paid and it can't run out. */
  localHeld?: (sessionId: string) => Promise<boolean>;
  /** Could a card payment for this checkout still go through? While it could, the same holds. Without it, no cards. */
  cardHeld?: (sessionId: string) => Promise<boolean>;
  /** Is a buyer's wallet in the middle of a protected payment for this checkout? */
  holdHeld?: (sessionId: string) => Promise<boolean>;
};

export type EngineConfig = {
  /** Server-side secret for hashing API keys. At least 32 characters. */
  pepper: string;
  /**
   * Decoy keys: real-looking secret keys that belong to no project, planted
   * where a thief would look (old backups, a config file, a password vault).
   * Nobody honest ever uses one, so a request carrying one means a leak:
   * `onDecoy` is told (and pauses money going out), and the caller gets the
   * same "invalid API key" as any wrong key, so they learn nothing.
   */
  decoyKeyIds?: readonly string[];
  onDecoy?: (keyId: string) => void;
  /** Told of every event sent to a merchant, so owners can be alerted to the ones that matter. */
  onEvent?: (merchantId: string, type: WebhookEventType, data: Record<string, unknown>) => void;
  /** An update to a project's webhook was given up on after every retry. */
  onWebhookGaveUp?: (merchantId: string, type: WebhookEventType) => void;
  /** Hosted checkout origin, e.g. https://pay.recievr.com */
  checkoutBase: string;
  /** Deployed router contract per chain (wallet mode). */
  routers: Partial<Record<ChainId, string>>;
  /** The local-payments contract and the one dollar coin it pays in. Unset: paying with local money doesn't exist. */
  local?: { chain: ChainId; address: string; token: string };
  /** The protected-payments contract, the same way. Unset: it isn't offered. */
  hold?: { chain: ChainId; address: string; token: string };
  /** Recievr hot wallet per chain (deposit mode sweeps and forwards). */
  hotWallets: Partial<Record<ChainId, string>>;
  feeBps: number;
  /** Smallest fee, in cents, on a payment Recievr pays out itself. Contract payments pay the flat percentage. */
  feeMinCents: number;
  slippageBps: number;
  /**
   * An address payment in a different dollar stablecoin than the merchant receives (USDT for USDC) is valued
   * at par for the customer. Converting it costs the exchange fee and any small gap between the two, so its
   * minimum out may sit this far under the full amount. The contract's market floor still applies.
   */
  stableSwapToleranceBps: number;
  /**
   * Checkouts at or above this many cents ask the customer for their name and country before a token can be
   * picked, as money laundering rules expect for one-off payments of $1,000 or more. 0 turns it off.
   */
  payerDetailsCents: number;
  /** Countries (two letters) whose customers can't pay: the comprehensively sanctioned ones by default. */
  blockedCountries: readonly string[];
  maxPriceImpactBps: number;
  walletQuoteSeconds: number;
  depositQuoteSeconds: number;
  sessionSeconds: number;
  /**
   * How long after a checkout closes its address is still watched, so a
   * payment already on its way (a slow exchange withdrawal) is still matched.
   * After this the address is retired: never shown, never reused, not watched.
   */
  lateWindowSeconds: number;
  /** Short payments within the smaller of these two still count as paid. */
  toleranceCents: number;
  toleranceBps: number;
  dustCents: number;
  /** Give up on the conversion or forward after this many signer errors. */
  maxSignerAttempts: number;
  /**
   * A converted payment waits a random time in this range, then goes out to
   * the company together with its other waiting payments in one transfer, so
   * neither the amount nor the moment lines up with a single order.
   */
  forwardDelayMinSeconds: number;
  forwardDelayMaxSeconds: number;
  /** At most this many payments in one transfer. */
  forwardBatchMax: number;
  livemode: boolean;
  /**
   * The sandbox: test keys only, simulated payments, and new payout addresses usable at once so a
   * developer sees a payment settle without waiting a day. Refused together with livemode.
   */
  sandbox: boolean;
  /**
   * Recievr's public site. When set, the checkout's "Recievr Secure" mark links there with the project's
   * referral code, so every checkout doubles as an invitation.
   */
  siteUrl?: string;
  /** Share of Recievr's fee on a referred project's payments credited to the project that referred it. */
  referralShareBps: number;
  /**
   * Launch limits while the service proves itself: the most one checkout may ask for, and the most a project's
   * checkouts may ask for in any 24 hours (checkouts that expired unpaid don't count). Unset: no limit.
   */
  maxCheckoutCents?: number;
  dailyCheckoutCents?: number;
  /** How long after a referred project joins its payments still earn the referrer a share. */
  referralMonths: number;
  /**
   * Networks whose token deposits this server watches end to end. A deposit address is only ever given out on
   * one of these: money sent where nothing watches would arrive and never be credited. Empty (the default): none,
   * so a server that forgets to say gives out no addresses rather than ones it can't see.
   */
  depositChains: readonly ChainId[];
  /**
   * Whether the signer can move value between networks (a float on each, say). Today's can't: a swap stays on one
   * chain. So this is off, and a network is offered only where the business has a payout address on it.
   */
  crossNetworkPayouts: boolean;
  /** Networks whose native-coin deposits are watched too. Empty (the default): a native coin is never quoted to an address. */
  nativeDepositChains: readonly ChainId[];
};

/** Only what a deposit record holds, from a transfer our own lookup read. */
const transferOf = (t: DepositTransfer): DepositTransfer => ({ txHash: t.txHash, logIndex: t.logIndex, token: t.token, amount: t.amount, senders: t.senders, depth: t.depth, canonical: t.canonical, succeeded: t.succeeded, seenAt: t.seenAt });

/** Whole dollars for messages: 500000 cents reads "$5,000". */
const dollars = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

export const DEFAULT_CONFIG: Omit<EngineConfig, "pepper" | "checkoutBase" | "routers" | "hotWallets"> = Object.freeze({
  feeBps: FEE_BPS,
  feeMinCents: FEE_MIN_CENTS,
  referralShareBps: 2_000,
  referralMonths: 12,
  depositChains: [],
  nativeDepositChains: [],
  crossNetworkPayouts: false,
  slippageBps: 50,
  stableSwapToleranceBps: 30,
  payerDetailsCents: 100_000,
  blockedCountries: ["CU", "IR", "KP", "SY"],
  maxPriceImpactBps: 100,
  walletQuoteSeconds: 120,
  depositQuoteSeconds: 900,
  sessionSeconds: 3600,
  lateWindowSeconds: 7 * 86_400,
  toleranceCents: 100,
  toleranceBps: 200,
  dustCents: 100,
  maxSignerAttempts: 5,
  forwardDelayMinSeconds: 30 * 60,
  forwardDelayMaxSeconds: 6 * 3600,
  forwardBatchMax: 50,
  livemode: false,
  sandbox: false,
});

/* ------------------------------------------------------------------ */
/* Records                                                             */
/* ------------------------------------------------------------------ */

/** What the project is for. It picks the dashboard's setup steps and code samples; it changes no money rule. */
export const USE_CASES = ["sales", "store", "invoices", "subscriptions", "donations", "platform", "custom"] as const;
export type UseCase = (typeof USE_CASES)[number];

/** What one test delivery to a project's webhook address did. */
export type WebhookTestResult = { delivered: boolean; status: number; error: string | null; eventId: string; ms: number };

export type Merchant = {
  id: string;
  name: string;
  /** Shown to customers on the checkout so they can see who they are paying. Empty for a business without a website. */
  domain: string;
  /** Empty for a business without a server of its own: nothing is sent. */
  webhookUrl: string;
  /** Newest first. Deliveries are signed with the first, and also with the second for a day after a change. */
  webhookSecrets: string[];
  /** When the signing secret last changed. */
  webhookSecretChangedAt?: Date;
  /** The event types this project wants. Unset means every type. */
  webhookEvents?: WebhookEventType[];
  allowedOrigins: string[];
  settlement: SettlementAddress;
  /** When set, each payment settles to a fresh address derived from this xpub (privacy). */
  settlementXpub?: string;
  /** This company's own wallet index on the signer's wallet branch. */
  vault?: number;
  apiKey: { keyId: string; hash: string; revokedAt: Date | null };
  /** Keys limited to some scopes, for places that shouldn't hold the main key (a storefront, a reporting job). */
  restrictedKeys?: { keyId: string; hash: string; label: string; scopes: ApiScope[]; createdAt: Date; revokedAt: Date | null }[];
  /** Referral code of the project that brought this one, if any. */
  referredBy?: string;
  /** Paused projects can't start new checkouts; payments already under way still complete. */
  pausedAt?: Date;
  /** False when the shop has turned off the line on its receipts inviting customers to take crypto payments too. */
  receiptInvite?: boolean;
  useCase?: UseCase;
  /** When a test event last reached the current webhook address with success. Cleared when the address changes. */
  webhookCheckedAt?: Date;
  createdAt?: Date;
  /**
   * The business's own limits, set from its verification level. When present they replace the launch limits.
   * `group` holds every project of the business (this one included): the month is counted across all of them,
   * so a business can't pass its limit by making more projects.
   */
  limits?: BusinessLimits;
  /** The project's checkout settings. Unset fields keep the defaults. */
  settings?: CheckoutSettings;
  /** Payment links and invoices, newest first. */
  links?: PaymentLink[];
  /**
   * Where payments on a same-coin network (Bitcoin) go, in that coin: one address per network. Held for 24 hours
   * after it's set, like the main payout address, and refused if it looks like one the business already uses.
   */
  coinPayouts?: Partial<Record<ChainId, SettlementAddress>>;
  /**
   * Where payments on another EVM network are paid out, on that network, in a dollar coin. Each address has the
   * same checks and 24-hour hold as the main one. A network without one isn't offered to customers.
   */
  networkPayouts?: Partial<Record<ChainId, SettlementAddress>>;
  /** Read-only income records shared with a lender, landlord or accountant. */
  incomeShares?: IncomeShare[];
  /** Billing plans: an invoice emailed to one customer every week or month. */
  plans?: BillingPlan[];
  /** The logo, a few words and social accounts shown on sale pages. */
  profile?: ShopProfile;
};

export type PaymentLink = {
  id: string;
  /** The price. For a link where the customer chooses, the suggested amount (0 for none). */
  amountCents: number;
  /** The customer chooses how much, between these (donations, tips, top-ups). */
  custom?: { minCents: number; maxCents: number };
  /** An invoice's lines. The amount is their total. */
  items?: LinkItem[];
  /** After this, the link no longer opens. */
  expiresAt?: Date;
  /** Stops opening after this many payments (limited stock, tickets). */
  maxPayments?: number;
  /** Payments counted so far, for a link with a limit. Updated as it's opened. */
  paid?: number;
  /** A limited link's recent checkouts, so it never sells more than it has. Sealed, never shown. */
  tracked?: string[];
  /** What the customer is paying for, shown on the checkout. */
  label: string;
  /** Comes back on every checkout and webhook from this link. */
  reference: string;
  /** An invoice: one payment, and the same checkout until it's paid or runs out. */
  once: boolean;
  active: boolean;
  createdAt: Date;
  /** How many checkouts the link has made. */
  opened: number;
  /** An invoice that reminds its customer by email until it's paid. */
  bill?: InvoiceBill;
  /** An invoice's current checkout, so a second visit reopens it. Stored sealed with the project, never shown. */
  open?: { sessionId: string; token: string };
  /** An invoice paid in parts, in order: a deposit, then the rest. Only the last part asked for can be paid. */
  parts?: InvoicePart[];
  /** Where later parts are sent. Removed once the last one is asked for. */
  partsTo?: string;
  /** Opens on a sale page with photos first, instead of straight on the checkout. */
  page?: SalePage;
};
/** `askedAt` is set when the business asks for it. `state` is worked out from its checkouts each time it's read. */
export type InvoicePart = { label: string; amountCents: number; askedAt?: Date; /** Its checkouts. Sealed, never shown. */ tried?: string[]; state?: "later" | "due" | "paying" | "paid" };
/**
 * Who an invoice reminds, and when it's due. The address is removed as soon as reminding is over: paid, stopped, or
 * the last reminder sent.
 */
export type InvoiceBill = { to?: string; dueAt: Date; sent: number[]; ended?: "paid" | "customer" | "business" | "done" };
/** Days from the due date that a reminder goes out: before, on the day, then further apart. */
export const REMINDER_DAYS = [-3, 0, 3, 7, 14] as const;
/** A link to a business's own income through Recievr: monthly totals, never a customer or an order. */
export type IncomeShare = { id: string; label: string; months: number; createdAt: Date; expiresAt: Date; secret: string };
export type IncomeRecord = {
  merchantName: string;
  merchantDomain: string;
  /** Newest first, months without a payment included, so a gap can't be hidden. The first is the month so far. */
  months: { month: string; payments: number; receivedCents: number; refundedCents: number }[];
  receivedCents: number;
  refundedCents: number;
  payments: number;
  /** How many different wallets paid, and the largest one's share: a business paying itself shows here. */
  payers: number;
  topPayerBps: number;
  checkedAt: Date;
  expiresAt: Date;
  testMode: boolean;
};
export const INCOME_LIMITS = { shares: 10, months: [3, 6, 12] as readonly number[], maxDays: 90, payments: 10_000 };
export type LinkItem = { label: string; quantity: number; unitCents: number };

/** One invoice a plan sent. */
export type PlanInvoice = { number: number; linkId: string; issuedAt: Date; dueAt: Date; state: "open" | "paid" | "overdue" };
export type BillingPlan = {
  id: string;
  label: string;
  items?: LinkItem[];
  amountCents: number;
  every: "week" | "month";
  /** The customer's email address. The merchant record is sealed at rest, like every record. */
  customer: string;
  /** Days the customer has to pay each invoice before it's overdue. */
  dueDays: number;
  /** When the next invoice goes out. */
  nextAt: Date;
  /** The day of the month a monthly plan bills on: the day it started, or the month's last day if shorter. */
  anchorDay: number;
  active: boolean;
  createdAt: Date;
  /** How many invoices it has sent: the next one's number is this plus one. */
  issued: number;
  /** The most recent invoices, newest first. */
  invoices: PlanInvoice[];
  /** Stops after this many invoices, if set. */
  maxInvoices?: number;
};
export type PlanInput = { label: string; amountCents?: number; items?: LinkItem[]; every: "week" | "month"; customer: string; dueDays?: number; startAt?: Date; maxInvoices?: number };
export const PLAN_LIMITS = { perProject: 200, kept: 24, maxDueDays: 60 } as const;
const EMAIL_RE = /^[^\s@<>()[\],;:"]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
/** The same day of the month next time, or the month's last day when it has no such day (31 Jan, then 28 Feb). */
export function nextPeriod(from: Date, every: "week" | "month", anchorDay: number): Date {
  if (every === "week") return new Date(from.getTime() + 7 * 86_400_000);
  const y = from.getUTCFullYear(), mo = from.getUTCMonth() + 1;
  const last = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, mo, Math.min(anchorDay, last), from.getUTCHours(), from.getUTCMinutes()));
}
/** What a run of the billing job did, for the server to email and record. */
export type BillingRun = {
  issued: { merchant: Merchant; plan: BillingPlan; link: PaymentLink; invoice: PlanInvoice }[];
  paid: number;
  overdue: number;
};

export type LinkInput = {
  amountCents?: number;
  label: string;
  reference?: string;
  once?: boolean;
  custom?: { minCents: number; maxCents: number };
  items?: LinkItem[];
  expiresAt?: Date;
  maxPayments?: number;
  /** An invoice only: remind this customer by email around the due date until it's paid. */
  bill?: { to: string; dueAt: Date };
  /** An invoice only: paid in these parts, which add up to its total. The first is due now, the rest when asked for. */
  parts?: { label: string; amountCents: number }[];
  /** Where to send the later parts. */
  partsTo?: string;
  /** A reusable link only: show this before the checkout. */
  page?: { description?: string; photos?: string[]; delivery?: boolean };
};
/** One reminder to email. `amountCents` and `reference` are of the part that's due, for an invoice in parts. */
export type Reminder = { merchant: Merchant; link: PaymentLink; to: string; dueAt: Date; day: number; amountCents: number; reference: string };
/** What anyone holding a proof link may see about a payment, read afresh each time it's opened. */
export type PaymentProof = {
  state: "paid" | "refunded" | "part_refunded" | "checking" | "not_paid";
  merchantName: string;
  merchantDomain: string;
  reference: string;
  amountCents: number;
  refundedCents: number;
  paidAt?: Date;
  paidWith?: ReceiptMail["paidWith"];
  byCard?: true;
  txHash?: string;
  chain?: ChainId;
  checkedAt: Date;
  testMode: boolean;
};

const MIN_CENTS = 100;
const MAX_CENTS = 100_000_000;
const PAID_STATES = new Set(["paid", "converting", "forwarding", "settled", "held"]);
/** Sales a project can start at the till: plenty for a busy shop, too few to be a way of making checkouts in bulk. */
const TILL_LIMIT = { burst: 30, perSecond: 30 / 600 };

/** Stands in for the sender of a payment the watcher couldn't trace, so screening holds it. */
const UNKNOWN_SENDER = "sender-unknown";

/** Pictures added: a batch at once, then one every 30 seconds. */
const IMAGE_LIMIT = { burst: 30, perSecond: 1 / 30 };
export const LINK_LIMITS = { parts: 6, perProject: 100, kept: 500, items: 20, maxPayments: 500, perLink: { burst: 30, perSecond: 30 / 3600 }, perVisitor: { burst: 10, perSecond: 10 / 3600 } };
const cleanLabel = (x: unknown) => (typeof x === "string" ? x.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) : "");

/**
 * What a business can choose for its checkout: the networks customers may pay on (all when unset), how long a
 * checkout stays open, and an accent colour.
 */
export type CheckoutSettings = { networks?: ChainId[]; checkoutMinutes?: number; color?: string; customerPaysFee?: boolean; /** Buyers may have their money wait until the order arrives. */ protect?: { sendDays: number; checkDays: number } };
/** What the contract allows, and what a sale can reasonably take. */
export const PROTECT_DAYS = { send: [1, 30], check: [2, 30] } as const;

/**
 * The price to ask when the customer pays Recievr's fee: the smallest amount that still leaves the business its
 * full price after the fee. Fees round down, so this never leaves the business short.
 */
export function withFee(baseCents: number, feeBps: number, minCents: number): number {
  let g = baseCents + feeCents(baseCents, feeBps, minCents);
  while (g - feeCents(g, feeBps, minCents) < baseCents) g++;
  while (g - 1 - feeCents(g - 1, feeBps, minCents) >= baseCents) g--;
  return g;
}
export const CHECKOUT_MINUTES = { min: 15, max: 1440 };

export type BusinessLimits = { perCheckoutCents?: number; monthlyCents?: number; group: string[] };
/** A dollar or more in a dollar coin, or any other listed coin: enough for a person to look at. */
const worthLooking = (t: Token, amount: bigint) => t.class !== "usd-stable" || amount >= centsToUnits(MIN_CENTS, t.decimals);
const MONTH_MS = 30 * 86_400_000;

export type SessionQuote = {
  mode: PaymentMode | "local";
  token: Token;
  payAmount: bigint;
  minOut: bigint;
  expiresAt: Date;
  depositAddress?: string;
  uri?: string | null;
};

export type HistoryEntry = { at: Date; event: SessionEvent | "created"; state: SessionState; note?: string };

export type Session = {
  id: string;
  merchantId: string;
  reference: string;
  amountCents: number;
  /** When the customer pays Recievr's fee: the business's own price. amountCents is this plus the fee. */
  baseCents?: number;
  /** The payment link or invoice this checkout was opened from. */
  linkId?: string;
  /** A sale taken at the till, by this team member's account id. */
  tillBy?: string;
  /**
   * Paid out in the coin itself (Bitcoin): the address fixed when the quote was given, and the payout
   * transaction once the signer has sent it.
   */
  sameCoin?: {
    chain: ChainId;
    to: string;
    /** The outputs and fee of the first payout request, fixed: a retry asks for exactly the same, so it can never become a second payout. */
    plan?: { inputs: { txid: string; vout: number; amount: bigint }[]; feeAmount: bigint; maxNetworkFee: bigint };
    sweep?: { txHash: string; merchantAmount: bigint; networkFee: bigint; feeAmount: bigint };
  };
  settlementToken: Token;
  state: SessionState;
  createdAt: Date;
  expiresAt: Date;
  clientTokenHash: string;
  /** 32-byte on-chain reference the router event carries. */
  ref: string;
  /** Where this payment settles: the merchant's fixed address, or a fresh one from its xpub. */
  payTo?: string;
  /**
   * Set while the customer pays on another network than the business's main one: the payout address there, fixed
   * when the network was picked, and the main terms to go back to if they pick another.
   */
  away?: { payout: SettlementAddress; home: { token: Token; payTo?: string } };
  /** The secret in this payment's proof link, once someone asked for one. */
  proof?: string;
  /** Paid on another network than the one shown, and matched anyway: the network that was asked for. */
  movedFrom?: ChainId;
  /** The company wallet this payment is converted into and paid out from. */
  vault?: number;
  /** Paid through a one-time forwarder straight to the merchant; Recievr never holds it. */
  tunnel?: { chain: ChainId; intent: TunnelIntent; transfers: ChainTransfer[] };
  /** "chain:address" of the deposit address, once one is assigned. */
  depositKey?: string;
  /** Index of the deposit address under the deposit key, so the signer can derive its key to move the payment. */
  depositIndex?: number;
  quote?: SessionQuote;
  /**
   * Paying with local money: the contract and business address fixed when it began, because a disputed payment can
   * finish days later. `until` covers the moment before an order exists; from then on the order itself is asked.
   */
  local?: { contract: string; merchant: string; until: Date };
  /**
   * Paying by card, in the business's own account with a card provider: the money never passes through Recievr, so
   * there is no fee and nothing to send on. `until` covers the moment before the provider's page exists.
   */
  card?: { until: Date; paid?: CardPaid };
  /** A protected payment: where its money is, as two providers show it. `until` covers the moment before the wallet is asked. */
  hold?: { until: Date; facts?: HoldFacts };
  deposits: DepositTransfer[];
  routerEvents: RouterPaidEvent[];
  payment?: { txHash: string; chain: ChainId };
  progress?: { have: number; need: number };
  /** Confirmed value received so far, for short payments. */
  receivedCents?: number;
  conversion?: { hashes: string[]; attempts: number; amountIn: bigint; realizedOut?: bigint; minOut?: bigint; askedAt?: Date };
  forward?: {
    plan?: ForwardPlan;
    hashes: string[];
    attempts: number;
    transfers: ChainTransfer[];
    /** Not paid out before this; then it leaves with the company's other waiting payments. */
    dueAt?: Date;
    /** The transfer this payment went out in, and its own part of it. */
    batch?: { id: string; members: string[]; share: bigint; fee: bigint };
  };
  /** Customer paid again for the same session; the merchant refunds these. */
  duplicates: string[];
  notes: string[];
  history: HistoryEntry[];
  /** Problems the customer reported, and what the automatic check found. */
  reports?: Report[];
  /** How the customer rated paying, once, after it's done. */
  feedback?: Feedback;
  /** The customer asked for an emailed receipt. The address is kept only until it is sent. */
  receipt?: SessionReceipt;
  /** Who paid, for payments at or above `payerDetailsCents`. Kept with the payment record. */
  payer?: { name: string; country: string; at: string };
  /** Where the buyer wants it sent, for a sale page that asks. */
  delivery?: Delivery;
  /** The business's own customer, as it sent it when making the checkout. */
  customer?: SessionCustomer;
  /** Refunds the business sends from its own wallet. Recievr records them and checks each on the network. */
  refunds?: Refund[];
};

export type HoldFacts = { stage: "held" | "sent" | "disputed" | "paid" | "returned"; sendBy: Date; objectBy?: Date; fee?: bigint; paidCents?: number; returnedCents?: number; txHash?: string };
/** Paid, but still in the contract: not the business's yet. */
export const isWaiting = (s: Pick<Session, "hold">) => !!s.hold?.facts && s.hold.facts.stage !== "paid" && s.hold.facts.stage !== "returned";
/** A card payment can be refunded by the business or taken back by the buyer's bank, so this changes after the sale. */
export type CardPaid = { id: string; provider: string; amountCents: number; refundedCents: number; disputed: boolean; paidAt: Date };
export type SessionCustomer = { id?: string; email?: string; name?: string };

export type Refund = {
  id: string;
  amountCents: number;
  /** The customer's address, on the network and in the coin the business was paid in. Empty while asking. */
  to: string;
  chain: ChainId;
  token: string;
  symbol: string;
  /** Exactly what to send, in the coin's smallest unit. */
  units: bigint;
  /** asking: waiting for the customer to give their address through the refund link. */
  status: "asking" | "waiting" | "confirmed" | "cancelled";
  /**
   * The refund link's secret, while asking. The record is sealed at rest; the link is the only way in, and it is
   * found by the checkout id inside it, so no lookup column holds anything.
   */
  ask?: { secret: string; expiresAt: Date; answeredAt?: Date };
  txHash?: string;
  createdAt: Date;
  confirmedAt?: Date;
};

/** A refund link: the customer gives their own address, so the business never types it. */
export const REFUND_ASK = { days: 30, perLink: { burst: 10, perSecond: 10 / 3600 } } as const;
const REFUND_TOKEN = /^(sess_[A-Za-z0-9_-]{6,58})\.(rfdt?_[A-Za-z0-9_-]{6,58})\.([A-Za-z0-9_-]{32})$/;
export const refundToken = (sessionId: string, r: Pick<Refund, "id" | "ask">) => (r.ask ? `${sessionId}.${r.id}.${r.ask.secret}` : null);

/** A report a person still has to look at. */
export const needsPerson = (s: Pick<Session, "reports">) => (s.reports ?? []).some((r) => r.escalated && !r.resolved);
const PROOF_TOKEN = /^(sess_[A-Za-z0-9_-]{6,58})\.prft?_([A-Za-z0-9_-]{32})$/;
const INCOME_TOKEN = /^(mer_[A-Za-z0-9_-]{6,58})\.(inct?_[A-Za-z0-9_-]{6,58})\.([A-Za-z0-9_-]{32})$/;
const INCOME_RATE = { burst: 20, perSecond: 20 / 3600 };
const PROOF_LIMIT = { burst: 30, perSecond: 30 / 600 };
const DAY_MS = 86_400_000;
/** Reminding is over: the address goes with it. */
const endBill = ({ to: _to, ...bill }: InvoiceBill, ended: NonNullable<InvoiceBill["ended"]>): InvoiceBill => ({ ...bill, ended });
/** The part of an invoice that's due: the last one asked for. */
const partDue = (l: Pick<PaymentLink, "parts">) => Math.max(0, (l.parts ?? []).filter((p) => p.askedAt).length - 1);
/** A part's own reference, so a deposit and a balance are never mistaken for each other. */
export const partReference = (l: Pick<PaymentLink, "parts" | "reference">, i = partDue(l)) => (l.parts ? `${l.reference} part ${i + 1} of ${l.parts.length}` : l.reference);
/** How long a direct payout may go unseen before the signer is asked again. A Solana transaction expires in about a minute. */
const DIRECT_RETRY_MS = 5 * 60_000;
const DONE_STATES = new Set(["paid", "converting", "forwarding", "settled"]);


/** Networks paid out straight from the checkout's own address by the signer (payDirect), in the coin that arrived. */
export const paysDirect = (chain: ChainId): boolean => CHAINS[chain]?.family === "solana";

/** The dollar coin paid out on an EVM network: the business's own coin where it exists there, or the other one. */
export function payoutAssetOn(chain: ChainId, symbol: string): Token | null {
  if (!RECEIVING_CHAINS.includes(chain) && !paysDirect(chain)) return null;
  const there = SETTLEMENT_ASSETS.filter((t) => t.chain === chain);
  return there.find((t) => t.symbol === symbol) ?? there[0] ?? null;
}

/** Short payments within this many cents still count as paid: the smaller of a flat amount and a share of the price. */
export function toleranceFor(amountCents: number, cfg: Pick<EngineConfig, "toleranceCents" | "toleranceBps">): number {
  return Math.min(cfg.toleranceCents, Math.floor((amountCents * cfg.toleranceBps) / 10_000));
}

export class EngineError extends Error {
  constructor(
    readonly code: "UNAUTHORIZED" | "FORBIDDEN" | "RATE_LIMITED" | "IDEMPOTENCY_CONFLICT" | "INVALID_REQUEST" | "NOT_FOUND" | "QUOTE_REFUSED" | "SESSION_CLOSED" | "BUSY",
    message: string,
    readonly retryAfterMs = 0,
  ) {
    super(message);
    this.name = "EngineError";
  }
}

/** What the hosted checkout may see. No merchant secrets, no other sessions. */
export type CheckoutView = {
  id: string;
  merchant: { name: string; domain: string; networks?: ChainId[]; /** Networks where only one coin is taken, and which. */ onlyCoin?: Partial<Record<ChainId, string>>; color?: string; logo?: string };
  /** Link to Recievr's site carrying this project's referral code, when the server has a public site. */
  poweredBy?: string;
  /** Show the invitation line on the receipt, after the payment is done. Only with poweredBy. */
  receiptInvite?: boolean;
  reference: string;
  amountCents: number;
  /** Set when the customer pays Recievr's fee: the part of amountCents that is the fee. */
  feeCents?: number;
  settlement: { symbol: string; chain: ChainId };
  state: SessionState;
  expiresAt: string;
  /** When the payment was confirmed, not when anyone looked. */
  paidAt?: string;
  quote?: { mode: PaymentMode | "local"; chain: ChainId; token: string; symbol: string; decimals: number; payAmount: string; expiresAt: string; depositAddress?: string; uri?: string | null; addressExpiresAt?: string };
  progress?: { have: number; need: number; etaSeconds: number };
  payment?: { txHash: string; chain: ChainId };
  /** Paid by card. */
  card?: true;
  /** The customer sent it on another network than the one shown, and it was matched: the network they were asked to use. */
  movedFrom?: ChainId;
  /** Set while the session is short: what has arrived and what is still missing. */
  short?: { receivedCents: number; missingCents: number };
  /** This server can email a receipt. */
  receipts?: boolean;
  /** The customer asked for one: where it goes (masked) and how far it got. */
  receipt?: { to: string; status: "waiting" | "queued" | "sent" | "failed" };
  /** A payment this size asks for the customer's name and country first. */
  payerDetails?: "needed" | "given";
};

/* ------------------------------------------------------------------ */
/* Engine                                                              */
/* ------------------------------------------------------------------ */

/**
 * A merchant's reference (their order id) on a checkout or payout. It comes back in API responses, webhooks
 * and both dashboards, so only plain characters are taken: anyone who shows it, however they build their
 * page, can't be caught out by markup in it.
 */
export const REFERENCE_RE = /^[A-Za-z0-9 _.:#\/@+=,()-]{1,100}$/;

export function checkReference(reference: unknown): asserts reference is string {
  if (typeof reference !== "string" || !REFERENCE_RE.test(reference)) {
    throw new EngineError("INVALID_REQUEST", "reference must be 1 to 100 characters: letters, digits, spaces and - _ . : # / @ + = , ( )");
  }
}

export class RecievrEngine {
  private readonly cfg: EngineConfig;
  // Per worker, not shared: rate-limit counters and the screening cache.
  private readonly buckets = new BoundedMap<string, Bucket>(200_000);
  private readonly flaggedCache = new BoundedMap<string, boolean>(50_000);
  /** Events raised while a session is being changed; saved with it. */
  private readonly pending = new WeakMap<Session, Outbox[]>();

  constructor(
    private readonly ports: EnginePorts,
    config: Pick<EngineConfig, "pepper" | "checkoutBase" | "routers" | "hotWallets"> & Partial<EngineConfig>,
    private readonly store: EngineStore = new MemoryStore(),
  ) {
    this.cfg = { ...DEFAULT_CONFIG, ...config };
    if (this.cfg.pepper.length < 32) throw new RangeError("pepper must be at least 32 characters");
    if (this.cfg.sandbox && this.cfg.livemode) throw new RangeError("a live engine can't be a sandbox");
  }

  /** When a payout address counts as confirmed. In the sandbox the 24-hour wait is already over. */
  private confirmedAt(now: Date): Date {
    return this.cfg.sandbox && !this.cfg.livemode ? new Date(now.getTime() - SETTLEMENT_LOCK_MS) : now;
  }

  /* ---------- merchants ---------- */

  async registerMerchant(input: { name: string; /** Leave out, with the webhook and origins, for a business without a website. */ domain?: string; webhookUrl?: string; allowedOrigins: string[]; settlement: { chain: ChainId; symbol: string; address: string }; settlementXpub?: string; singleAddress?: boolean; referralCode?: string; useCase?: UseCase }): Promise<{
    merchant: Merchant;
    apiKey: string;
    webhookSecret: string;
  }> {
    const now = this.ports.clock.now();
    const domain = (input.domain ?? "").trim().toLowerCase();
    if (!domain && input.allowedOrigins.length) throw new EngineError("INVALID_REQUEST", "allowed origins need a website");
    if (domain && !input.webhookUrl) throw new EngineError("INVALID_REQUEST", "give a webhook URL");
    const hook = input.webhookUrl ? checkWebhookUrl(input.webhookUrl, !this.cfg.livemode) : null;
    if (hook && !hook.ok) throw new EngineError("INVALID_REQUEST", `webhook URL ${hook.reason}`);
    const origins = input.allowedOrigins.map((o) => normalizeOrigin(o, !this.cfg.livemode));
    if (origins.some((o) => o === null)) throw new EngineError("INVALID_REQUEST", "allowed origins must be exact https origins");
    const asset = settlementAsset(input.settlement.chain, input.settlement.symbol);
    if (!isValidPayoutAddress(input.settlement.chain, input.settlement.address)) throw new EngineError("INVALID_REQUEST", "settlement address fails validation");
    // A wallet address is all a business gives. An extended public key stays an optional extra through the API,
    // for businesses that want a new address of theirs for every payment; nothing asks for one.
    let settlementXpub: string | undefined;
    if (input.settlementXpub !== undefined) {
      if (!this.ports.payTo || !this.ports.checkXpub) throw new EngineError("INVALID_REQUEST", "fresh settlement addresses aren't available on this server");
      let owned: string | null;
      try {
        owned = this.ports.checkXpub(asset.chain, input.settlementXpub, input.settlement.address);
      } catch (err) {
        const msg = (err as Error).message;
        throw new EngineError("INVALID_REQUEST", /private key/.test(msg) ? "That's a private key. Never share it: give the extended public key, which starts with xpub." : "That isn't a valid extended public key. It starts with xpub.");
      }
      // Money only ever goes to addresses the merchant's wallet will show.
      if (!owned) throw new EngineError("INVALID_REQUEST", "This extended public key doesn't belong to the wallet address you gave. Copy both from the same wallet and account.");
      settlementXpub = owned;
    }
    const key = issueApiKey("secret", this.cfg.livemode ? "live" : "test", this.cfg.pepper);
    const secret = newWebhookSecret();
    const merchant: Merchant = {
      id: this.ports.random.id("mer"),
      name: input.name.trim().slice(0, 80),
      domain,
      webhookUrl: hook?.url.toString() ?? "",
      webhookSecrets: [secret],
      allowedOrigins: origins as string[],
      settlement: { chain: asset.chain, token: asset.address, address: normalizeAddress(asset.chain, input.settlement.address), confirmedAt: this.confirmedAt(now), ...(await this.seenOnNetwork(asset.chain, input.settlement.address)) },
      apiKey: { keyId: key.keyId, hash: key.hash, revokedAt: null },
      createdAt: now,
    };
    if (settlementXpub) merchant.settlementXpub = settlementXpub;
    if (input.useCase !== undefined) {
      if (!USE_CASES.includes(input.useCase)) throw new EngineError("INVALID_REQUEST", "unknown use case");
      merchant.useCase = input.useCase;
    }
    if (input.referralCode) {
      // An unknown code is refused rather than dropped, so a typo is caught while the referrer is still around.
      const referrer = await this.byReferralCode(input.referralCode);
      if (!referrer) throw new EngineError("INVALID_REQUEST", "that referral code isn't known");
      merchant.referredBy = referrer.id;
    }
    if (this.ports.vaults) merchant.vault = await this.ports.vaults.next();
    await this.store.putMerchant(merchant);
    return { merchant, apiKey: key.plaintext, webhookSecret: secret };
  }

  /* ---------- referrals ---------- */

  /** A short code for the project, the same every time, that reveals nothing about it. */
  referralCode(m: Pick<Merchant, "id">): string {
    const h = createHmac("sha256", this.cfg.pepper).update(`referral:${m.id}`).digest();
    const abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let code = "";
    for (let i = 0; i < 8; i++) code += abc[(h[i] as number) % abc.length];
    return code;
  }

  private async byReferralCode(code: string): Promise<Merchant | null> {
    const want = code.trim().toUpperCase();
    if (!/^[A-Z2-9]{8}$/.test(want)) return null;
    return (await this.store.listMerchants()).find((m) => this.referralCode(m) === want) ?? null;
  }

  /**
   * What a project has earned by referring others: Recievr's fee on each referred project's settled payments
   * in its first months, times the referral share. A report only; paying it out is a normal payout.
   */
  async referralReport(merchantId: string): Promise<{ code: string; shareBps: number; projects: { id: string; name: string; joined: string | null; settledCents: number; feeCents: number; earnedCents: number }[]; earnedCents: number }> {
    const m = await this.merchant(merchantId);
    const projects = [];
    for (const r of (await this.store.listMerchants()).filter((x) => x.referredBy === m.id)) {
      const joined = r.createdAt ?? null;
      const until = joined ? new Date(joined.getTime()) : null;
      until?.setUTCMonth(until.getUTCMonth() + this.cfg.referralMonths);
      const settled = (await this.store.sessionsFor(r.id, 10_000)).filter((s) => s.state === "settled" && !s.card?.paid && (!until || s.createdAt < until));
      const settledCents = settled.reduce((a, s) => a + s.amountCents, 0);
      const fees = settled.reduce((a, s) => a + feeCents(s.amountCents, this.cfg.feeBps, this.cfg.feeMinCents), 0);
      projects.push({ id: r.id, name: r.name, joined: joined?.toISOString() ?? null, settledCents, feeCents: fees, earnedCents: Math.floor((fees * this.cfg.referralShareBps) / 10_000) });
    }
    return { code: this.referralCode(m), shareBps: this.cfg.referralShareBps, projects, earnedCents: projects.reduce((a, p) => a + p.earnedCents, 0) };
  }

  /** Every project on this server (owner tools only; never exposed over HTTP). */
  async merchants(): Promise<Merchant[]> {
    return this.store.listMerchants();
  }

  /** Issues a new secret key and revokes the old one at once, e.g. after a leak. */
  async rotateApiKey(merchantId: string): Promise<string> {
    const m = await this.store.getMerchant(merchantId);
    if (!m) throw new EngineError("NOT_FOUND", "no such project");
    const key = issueApiKey("secret", this.cfg.livemode ? "live" : "test", this.cfg.pepper);
    await this.save(m, { ...m, apiKey: { keyId: key.keyId, hash: key.hash, revokedAt: null } });
    return key.plaintext;
  }

  /* ---------- owner tools (dashboard and CLI only; never reachable with a project key) ---------- */

  async merchant(id: string): Promise<Merchant> {
    const m = await this.store.getMerchant(id);
    if (!m) throw new EngineError("NOT_FOUND", "no such project");
    return m;
  }

  /* ---------- restricted keys and project alerts ---------- */

  /** A key limited to `scopes`. Shown once; only its hash is kept. The project hears about it by webhook. */
  async issueRestrictedKey(merchantId: string, input: { label: string; scopes: ApiScope[] }): Promise<{ key: string; key_id: string; scopes: ApiScope[] }> {
    const m = await this.merchant(merchantId);
    const scopes = [...new Set(input.scopes)];
    if (scopes.length === 0 || scopes.some((x) => !API_SCOPES.includes(x))) throw new EngineError("INVALID_REQUEST", `scopes must be some of ${API_SCOPES.join(", ")}`);
    const label = input.label.trim().slice(0, 60);
    if (!label) throw new EngineError("INVALID_REQUEST", "give the key a label so you can tell it apart later");
    const live = (m.restrictedKeys ?? []).filter((k) => !k.revokedAt);
    if (live.length >= 20) throw new EngineError("INVALID_REQUEST", "a project can have at most 20 restricted keys; revoke one first");
    const issued = issueRestrictedKey(m.id, this.cfg.livemode ? "live" : "test", this.cfg.pepper);
    const now = this.ports.clock.now();
    await this.save(m, { ...m, restrictedKeys: [...(m.restrictedKeys ?? []), { keyId: issued.keyId, hash: issued.hash, label, scopes, createdAt: now, revokedAt: null }] });
    await this.notify(m, "project.api_key_created", { key_id: issued.keyId, label, scopes });
    return { key: issued.plaintext, key_id: issued.keyId, scopes };
  }

  async revokeRestrictedKey(merchantId: string, keyId: string): Promise<void> {
    const m = await this.merchant(merchantId);
    const k = (m.restrictedKeys ?? []).find((x) => x.keyId === keyId);
    if (!k) throw new EngineError("NOT_FOUND", "no such key");
    if (k.revokedAt) return;
    const now = this.ports.clock.now();
    await this.save(m, { ...m, restrictedKeys: (m.restrictedKeys ?? []).map((x) => (x.keyId === keyId ? { ...x, revokedAt: now } : x)) });
    await this.notify(m, "project.api_key_revoked", { key_id: keyId, label: k.label });
  }

  /**
   * Which project and key made an API call, for the request log. Checks the key in full, and answers
   * null for anything that isn't a working key of this server, so a bad key leaves no trace in any log.
   */
  async whoIs(apiKey: string): Promise<{ merchantId: string; kind: "secret" | "restricted"; keyId: string } | null> {
    if (/^rc(?:sk|rk)_(live|test)_/.exec(apiKey)?.[1] !== (this.cfg.livemode ? "live" : "test")) return null;
    if (apiKey.startsWith("rcrk_")) {
      const r = parseRestrictedKey(apiKey);
      const m = r ? await this.store.getMerchant(r.merchantId) : null;
      const k = m?.restrictedKeys?.find((x) => x.keyId === r?.keyId);
      return m && k && verifyRestrictedKey(apiKey, k, this.cfg.pepper) ? { merchantId: m.id, kind: "restricted", keyId: k.keyId } : null;
    }
    const p = parseApiKey(apiKey);
    const m = p?.kind === "secret" ? await this.store.merchantByKeyId(p.keyId) : null;
    return m && p && verifyApiKey(apiKey, m.apiKey, this.cfg.pepper) ? { merchantId: m.id, kind: "secret", keyId: p.keyId } : null;
  }

  async logRequest(e: Omit<ApiRequestEntry, "id" | "at">): Promise<void> {
    await this.store.logRequest({ ...e, id: this.ports.random.id("areq"), at: this.ports.clock.now() });
  }

  async requestLog(merchantId: string, limit = 100): Promise<ApiRequestEntry[]> {
    return this.store.requestsFor(merchantId, Math.min(Math.max(limit, 1), 200));
  }

  /** An event about the project itself rather than one checkout. */
  async notify(m: Merchant, type: WebhookEventType, data: Record<string, unknown>): Promise<void> {
    const now = this.ports.clock.now();
    const event: WebhookEvent = { id: this.ports.random.id("evt"), type, created: Math.floor(now.getTime() / 1000), livemode: this.cfg.livemode, data: { project_id: m.id, ...data } };
    await this.store.appendOutbox([{ id: event.id, merchantId: m.id, event, attempts: 0, nextAt: now, status: "pending" }]);
    this.cfg.onEvent?.(m.id, type, event.data);
  }

  /**
   * New webhook secret first. For WEBHOOK_SECRET_OVERLAP_MS every delivery carries a signature from
   * both, so a server still on the old secret keeps accepting events while it's updated.
   */
  async rotateWebhookSecret(merchantId: string): Promise<string> {
    const m = await this.merchant(merchantId);
    const secret = newWebhookSecret();
    await this.save(m, { ...m, webhookSecrets: [secret, ...m.webhookSecrets].slice(0, 2), webhookSecretChangedAt: this.ports.clock.now() });
    return secret;
  }

  /** Which event types reach the project's webhook. An empty or full list means every type. */
  async setWebhookEvents(merchantId: string, types: string[]): Promise<Merchant> {
    const m = await this.merchant(merchantId);
    const picked = [...new Set(types)];
    if (picked.some((t) => !SUBSCRIBABLE_EVENTS.includes(t as WebhookEventType))) throw new EngineError("INVALID_REQUEST", "unknown event type");
    if (!picked.length) throw new EngineError("INVALID_REQUEST", "pick at least one event");
    const next: Merchant = { ...m };
    if (picked.length === SUBSCRIBABLE_EVENTS.length) delete next.webhookEvents;
    else next.webhookEvents = SUBSCRIBABLE_EVENTS.filter((t) => picked.includes(t));
    await this.save(m, next);
    return next;
  }

  /**
   * A made-up event of one type, signed and sent like a real one, so a developer can test each
   * handler. Test mode only: a sample "paid" event must never reach a live server, which could
   * act on it. Every sample carries `"sample": true` and ids that start with sample_.
   */
  async sendSampleWebhook(merchantId: string, type: string): Promise<WebhookTestResult> {
    if (this.cfg.livemode) throw new EngineError("FORBIDDEN", "sample events are sent from test mode only");
    if (!SUBSCRIBABLE_EVENTS.includes(type as WebhookEventType)) throw new EngineError("INVALID_REQUEST", "unknown event type");
    const m = await this.merchant(merchantId);
    const now = this.ports.clock.now();
    const event: WebhookEvent = { id: this.ports.random.id("evt"), type: type as WebhookEventType, created: Math.floor(now.getTime() / 1000), livemode: false, data: { project_id: m.id, sample: true, ...sampleData(type as WebhookEventType) } };
    const started = Date.now();
    const r = await this.postWebhook(m, event, now);
    await this.store.appendOutbox([{ id: event.id, merchantId: m.id, event, attempts: 1, nextAt: now, status: isDelivered(r.status) ? "delivered" : "dead", sample: true, ...(r.error ? { lastError: r.error } : {}) }]);
    return { delivered: isDelivered(r.status), status: r.status, error: r.error, eventId: event.id, ms: Date.now() - started };
  }

  async setPaused(merchantId: string, paused: boolean): Promise<Merchant> {
    const m = await this.merchant(merchantId);
    const next: Merchant = { ...m };
    if (paused) next.pausedAt = this.ports.clock.now();
    else delete next.pausedAt;
    await this.save(m, next);
    return next;
  }

  async updateMerchant(merchantId: string, input: { name?: string; webhookUrl?: string; allowedOrigins?: string[]; receiptInvite?: boolean; useCase?: UseCase; settings?: CheckoutSettings }): Promise<Merchant> {
    const m = await this.merchant(merchantId);
    const next: Merchant = { ...m };
    if (input.settings !== undefined) {
      const { networks, checkoutMinutes, color } = input.settings;
      const clean: CheckoutSettings = {};
      if (networks !== undefined) {
        const list = [...new Set(networks)];
        if (!list.length || list.some((c) => !CHAINS[c] || !isCheckoutChain(c))) throw new EngineError("INVALID_REQUEST", "pick at least one network customers can pay on");
        clean.networks = list.sort();
      }
      if (checkoutMinutes !== undefined) {
        if (!Number.isSafeInteger(checkoutMinutes) || checkoutMinutes < CHECKOUT_MINUTES.min || checkoutMinutes > CHECKOUT_MINUTES.max) throw new EngineError("INVALID_REQUEST", `checkouts stay open ${CHECKOUT_MINUTES.min} to ${CHECKOUT_MINUTES.max} minutes`);
        clean.checkoutMinutes = checkoutMinutes;
      }
      if (color !== undefined) {
        if (!/^#[0-9a-f]{6}$/i.test(color)) throw new EngineError("INVALID_REQUEST", "the colour is a hex code like #1a6cff");
        clean.color = color.toLowerCase();
      }
      if (input.settings.customerPaysFee) clean.customerPaysFee = true;
      const p = input.settings.protect;
      if (p) {
        const fits = (n: number, [min, max]: readonly [number, number]) => Number.isSafeInteger(n) && n >= min && n <= max;
        if (!fits(p.sendDays, PROTECT_DAYS.send) || !fits(p.checkDays, PROTECT_DAYS.check)) throw new EngineError("INVALID_REQUEST", `give yourself ${PROTECT_DAYS.send.join(" to ")} days to send, and buyers ${PROTECT_DAYS.check.join(" to ")} to check`);
        clean.protect = { sendDays: p.sendDays, checkDays: p.checkDays };
      }
      next.settings = clean;
    }
    if (input.useCase !== undefined) {
      if (!USE_CASES.includes(input.useCase)) throw new EngineError("INVALID_REQUEST", "unknown use case");
      next.useCase = input.useCase;
    }
    if (input.receiptInvite !== undefined) next.receiptInvite = input.receiptInvite;
    if (input.name !== undefined) {
      if (!input.name.trim()) throw new EngineError("INVALID_REQUEST", "name can't be empty");
      next.name = input.name.trim().slice(0, 80);
    }
    if (input.webhookUrl !== undefined) {
      const hook = checkWebhookUrl(input.webhookUrl, !this.cfg.livemode);
      if (!hook.ok) throw new EngineError("INVALID_REQUEST", `webhook URL ${hook.reason}`);
      if (hook.url.toString() !== m.webhookUrl) delete next.webhookCheckedAt;
      next.webhookUrl = hook.url.toString();
    }
    if (input.allowedOrigins !== undefined) {
      const origins = input.allowedOrigins.map((o) => normalizeOrigin(o, !this.cfg.livemode));
      if (origins.length === 0 || origins.some((o) => o === null)) throw new EngineError("INVALID_REQUEST", "allowed origins must be exact https origins");
      next.allowedOrigins = origins as string[];
    }
    await this.save(m, next);
    return next;
  }

  /**
   * A new settlement address. Refused if invalid or a look-alike of the
   * current one; once accepted, forwards wait 24 hours before using it, so a
   * stolen dashboard session can't redirect money at once.
   */
  async changeSettlement(merchantId: string, address: string): Promise<Merchant> {
    const m = await this.merchant(merchantId);
    const issues = reviewSettlementChange(m.settlement, m.settlement.chain, address, []);
    if (issues.includes("invalid")) throw new EngineError("INVALID_REQUEST", "that address isn't valid on this network");
    // Saving the same Solana address again is how one set before this server could check it gets checked.
    const unchecked = needsTestTransfer(m.settlement);
    if (issues.includes("same_as_current") && !unchecked) throw new EngineError("INVALID_REQUEST", "that's already the settlement address");
    if (issues.includes("lookalike_of_known")) throw new EngineError("INVALID_REQUEST", "that address looks like the current one but isn't; this is how address poisoning works, so it's refused");
    const seen = paysDirect(m.settlement.chain) && this.payoutNetworks().includes(m.settlement.chain);
    if (seen) await this.mustBeWallet(m.settlement.chain, address);
    const next: Merchant = { ...m, settlement: { ...m.settlement, address: normalizeAddress(m.settlement.chain, address), confirmedAt: this.confirmedAt(this.ports.clock.now()) } };
    delete next.settlement.walletSeen;
    delete next.settlement.testTransferConfirmed;
    if (seen) next.settlement.walletSeen = true;
    await this.save(m, next);
    // Told at once, before any money can reach the new address: if this wasn't them, they have a day to act.
    await this.notify(next, "project.payout_address_changed", { chain: next.settlement.chain, previous_address: m.settlement.address, new_address: next.settlement.address, usable_from: settlementUnlocksAt(next.settlement).toISOString() });
    return next;
  }

  async recentSessions(merchantId: string, limit = 50): Promise<Session[]> {
    return this.store.sessionsFor(merchantId, limit);
  }

  /** One of this merchant's payments, or null: another merchant's id reads as not found. */
  async sessionFor(merchantId: string, id: string): Promise<Session | null> {
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) return null;
    const s = (await this.store.getSession(id))?.value;
    return s && s.merchantId === merchantId ? s : null;
  }

  /** Recievr's fee on a checkout, the same rule the payout uses. */
  feeOf(s: Pick<Session, "amountCents" | "card">): number {
    if (s.card?.paid) return 0;
    return feeCents(s.amountCents, this.cfg.feeBps, this.cfg.feeMinCents);
  }

  /* ---------- refunds ---------- */

  /**
   * Starts a refund of a paid checkout. Paid money is in the business's own wallet, so the business
   * sends it; this records how much, to whom and in which coin, so the network check can match it.
   */
  async startRefund(merchantId: string, sessionId: string, input: { amountCents: number; to?: string }): Promise<Refund> {
    const s0 = await this.sessionFor(merchantId, sessionId);
    if (!s0) throw new EngineError("NOT_FOUND", "no such payment");
    let made: Refund | null = null;
    await this.mutate(s0.id, (s) => {
      if (s.state !== "settled") throw new EngineError("INVALID_REQUEST", "only a paid payment can be refunded");
      if (s.card?.paid) throw new EngineError("INVALID_REQUEST", "refund a card payment in your card account; it shows here by itself");
      const left = refundableCents(s);
      if (!Number.isSafeInteger(input.amountCents) || input.amountCents < 1 || input.amountCents > left) throw new EngineError("INVALID_REQUEST", `refund from $0.01 up to the $${(left / 100).toFixed(2)} not yet refunded`);
      const tok = s.settlementToken;
      // No address: the customer is asked for it through a refund link, so nobody types it for them.
      const to = input.to?.trim() ?? "";
      if (to && !isValidAddress(tok.chain, to)) throw new EngineError("INVALID_REQUEST", `that isn't a ${CHAINS[tok.chain].name} address`);
      if ((s.refunds ?? []).filter((r) => r.status === "waiting" || r.status === "asking").length >= 5) throw new EngineError("INVALID_REQUEST", "finish or cancel the refunds already waiting first");
      const now = this.ports.clock.now();
      // A test refund says so in its id, so the gateway sends its link to the sandbox.
      const base = { id: this.ports.random.id(this.cfg.livemode ? "rfd" : "rfdt"), amountCents: input.amountCents, chain: tok.chain, token: tok.address, symbol: tok.symbol, units: centsToUnits(input.amountCents, tok.decimals), createdAt: now };
      made = to
        ? { ...base, to: normalizeKey(tok.chain, to), status: "waiting" }
        : { ...base, to: "", status: "asking", ask: { secret: randomBytes(24).toString("base64url"), expiresAt: new Date(now.getTime() + REFUND_ASK.days * 86_400_000) } };
      s.refunds = [...(s.refunds ?? []), made];
    });
    return made as unknown as Refund;
  }

  async cancelRefund(merchantId: string, sessionId: string, refundId: string): Promise<void> {
    const s0 = await this.sessionFor(merchantId, sessionId);
    if (!s0) throw new EngineError("NOT_FOUND", "no such payment");
    await this.mutate(s0.id, (s) => {
      const r = (s.refunds ?? []).find((x) => x.id === refundId);
      if (!r) throw new EngineError("NOT_FOUND", "no such refund");
      if (r.status !== "waiting" && r.status !== "asking") throw new EngineError("INVALID_REQUEST", "only a refund that hasn't been sent can be cancelled");
      r.status = "cancelled";
    });
  }

  /** The refund link's page: who is refunding, how much and in which coin. Nothing else about the payment. */
  async refundAsk(token: string, visitor: string): Promise<{ merchantName: string; amountCents: number; symbol: string; chain: ChainId; chainName: string; expiresAt: Date }> {
    const { r, m } = await this.refundByToken(token, visitor);
    return { merchantName: m.name, amountCents: r.amountCents, symbol: r.symbol, chain: r.chain, chainName: CHAINS[r.chain].name, expiresAt: (r.ask as NonNullable<Refund["ask"]>).expiresAt };
  }

  /** The customer's answer: their address, once. The business then sends exactly what the page showed. */
  async refundAnswer(token: string, visitor: string, address: string): Promise<{ to: string }> {
    const { s, r } = await this.refundByToken(token, visitor);
    const to = address.trim();
    if (!isValidAddress(r.chain, to)) throw new EngineError("INVALID_REQUEST", `that isn't a ${CHAINS[r.chain].name} address`);
    const key = normalizeKey(r.chain, to);
    await this.mutate(s.id, (cur) => {
      const x = (cur.refunds ?? []).find((y) => y.id === r.id);
      if (!x || x.status !== "asking" || !x.ask) throw new EngineError("SESSION_CLOSED", "this refund link has already been used");
      x.to = key;
      x.status = "waiting";
      x.ask = { ...x.ask, answeredAt: this.ports.clock.now() };
    });
    return { to: key };
  }

  private async refundByToken(token: string, visitor: string): Promise<{ s: Session; r: Refund; m: Merchant }> {
    const t = REFUND_TOKEN.exec(token);
    if (!t) throw new EngineError("NOT_FOUND", "no such refund");
    this.limit(`refund:${t[2]}`, REFUND_ASK.perLink);
    this.limit(`refund-visitor:${visitor}`, REFUND_ASK.perLink);
    const s = (await this.store.getSession(t[1] as string))?.value;
    const r = s?.refunds?.find((x) => x.id === t[2]);
    const secret = r?.ask?.secret ?? "";
    const given = t[3] as string;
    // Compared in constant time, and the same answer for every wrong link.
    if (!s || !r || !r.ask || secret.length !== given.length || !timingSafeEqual(Buffer.from(secret), Buffer.from(given))) throw new EngineError("NOT_FOUND", "no such refund");
    if (r.status !== "asking") throw new EngineError("SESSION_CLOSED", r.status === "cancelled" ? "this refund was cancelled" : "this refund link has already been used");
    if (this.ports.clock.now() >= r.ask.expiresAt) throw new EngineError("SESSION_CLOSED", "this refund link has ended");
    const m = (await this.store.getMerchant(s.merchantId)) as Merchant;
    return { s, r, m };
  }

  /**
   * Marks a refund done only after reading the transaction from the network: it succeeded, it is
   * deep enough to be final, and it sent at least the asked amount of the right coin to the
   * customer's address. A transaction counts for one refund only.
   */
  async confirmRefund(merchantId: string, sessionId: string, refundId: string, txHash: string): Promise<{ status: "confirmed" | "not_found" | "not_final" | "wrong" ; problem?: string }> {
    const s0 = await this.sessionFor(merchantId, sessionId);
    if (!s0) throw new EngineError("NOT_FOUND", "no such payment");
    const r0 = (s0.refunds ?? []).find((x) => x.id === refundId);
    if (!r0) throw new EngineError("NOT_FOUND", "no such refund");
    if (r0.status !== "waiting") throw new EngineError("INVALID_REQUEST", "this refund is already closed");
    const tx = normalizeTx(r0.chain, txHash.trim());
    if (!isTxId(r0.chain, tx)) throw new EngineError("INVALID_REQUEST", `that isn't a ${CHAINS[r0.chain].name} transaction ID`);
    const used = (await this.store.sessionsFor(merchantId, 5000)).some((x) => (x.refunds ?? []).some((r) => r.txHash?.toLowerCase() === tx.toLowerCase() && r.status === "confirmed"));
    if (used) return { status: "wrong", problem: "That transaction is already counted for another refund." };
    // The sandbox has no network: any well-formed ID stands in for a real transfer there, and only there.
    if (!(this.cfg.sandbox && !this.cfg.livemode)) {
      const lookup = this.ports.txLookup;
      if (!lookup) return { status: "not_found", problem: "We can't read that network yet. Contact support to record this refund." };
      let found: LookedUp[] | null;
      try {
        found = await lookup(r0.chain, tx);
      } catch {
        return { status: "not_found", problem: "We couldn't reach the network just now. Try again in a minute." };
      }
      if (found === null) return { status: "not_found", problem: "We can't read that network yet. Contact support to record this refund." };
      const right = found.filter((t) => t.succeeded && normalizeKey(r0.chain, t.to) === r0.to && normalizeKey(r0.chain, t.token) === normalizeKey(r0.chain, r0.token));
      if (!found.length) return { status: "not_found", problem: "We can't see that transaction yet. If you just sent it, try again in a minute." };
      if (!right.length) return { status: "wrong", problem: `That transaction didn't send ${r0.symbol} to the customer's address.` };
      const sent = right.reduce((a, t) => a + t.amount, 0n);
      if (sent < r0.units) return { status: "wrong", problem: `That transaction sent less than the refund.` };
      if (!right.every((t) => t.canonical !== false && t.depth >= CHAINS[r0.chain].confirmations)) return { status: "not_final", problem: "Seen, but not final yet. Try again in a few minutes." };
    }
    await this.mutate(s0.id, (s) => {
      const r = (s.refunds ?? []).find((x) => x.id === refundId);
      if (!r || r.status !== "waiting") return false;
      r.status = "confirmed";
      r.txHash = tx;
      r.confirmedAt = this.ports.clock.now();
      this.emit(s, "checkout.session.refunded", { refund_id: r.id, refund_cents: r.amountCents, refunded_cents: refundedCents(s, false), chain: r.chain, symbol: r.symbol, to: r.to, tx_hash: tx });
    });
    return { status: "confirmed" };
  }

  async webhookDeliveries(merchantId: string): Promise<Outbox[]> {
    return (await this.store.outboxFor(merchantId)).filter((o) => !o.receipt).sort((a, b) => b.event.created - a.event.created).slice(0, 100);
  }

  /** Sends a failed or delivered event again, now. */
  async redeliver(merchantId: string, eventId: string): Promise<void> {
    const o = (await this.store.outboxFor(merchantId)).find((x) => x.id === eventId && !x.receipt);
    if (!o) throw new EngineError("NOT_FOUND", "no such event");
    await this.store.updateOutbox({ ...o, status: "pending", nextAt: this.ports.clock.now(), manual: true });
  }

  /**
   * Resolves a secret or restricted key to its merchant. A restricted key works only for the scope asked for.
   * Same error for every failure, so keys can't be probed.
   */
  /** True only on the live server. Everything else is a test environment. */
  get livemode(): boolean {
    return this.cfg.livemode;
  }

  async authenticate(apiKey: string, scope?: ApiScope): Promise<Merchant> {
    if (this.cfg.decoyKeyIds?.length) {
      const id = /^rc(?:sk|rk|pk)_(?:live|test)_([A-Za-z0-9]{12})_/.exec(apiKey)?.[1];
      if (id && this.cfg.decoyKeyIds.includes(id)) {
        this.cfg.onDecoy?.(id);
        throw new EngineError("UNAUTHORIZED", "invalid API key");
      }
    }
    // A key for the other stack is refused before any lookup, so a test key can never reach live records.
    const env = /^rc(?:sk|rk)_(live|test)_/.exec(apiKey)?.[1];
    if (env !== (this.cfg.livemode ? "live" : "test")) throw new EngineError("UNAUTHORIZED", "invalid API key");
    if (apiKey.startsWith("rcrk_")) {
      const r = parseRestrictedKey(apiKey);
      const m = r ? await this.store.getMerchant(r.merchantId) : null;
      const k = m?.restrictedKeys?.find((x) => x.keyId === r?.keyId);
      if (!m || !k || !verifyRestrictedKey(apiKey, k, this.cfg.pepper) || m.apiKey.revokedAt) throw new EngineError("UNAUTHORIZED", "invalid API key");
      if (!scope || !k.scopes.includes(scope)) throw new EngineError("FORBIDDEN", "this key isn't allowed to do that");
      if (m.pausedAt) throw new EngineError("UNAUTHORIZED", "this project is paused");
      return m;
    }
    const parsed = parseApiKey(apiKey);
    const m = parsed ? await this.store.merchantByKeyId(parsed.keyId) : null;
    if (!m || parsed?.kind !== "secret" || !verifyApiKey(apiKey, m.apiKey, this.cfg.pepper) || m.apiKey.revokedAt) throw new EngineError("UNAUTHORIZED", "invalid API key");
    if (m.pausedAt) throw new EngineError("UNAUTHORIZED", "this project is paused");
    return m;
  }

  private limit(key: string, l: { burst: number; perSecond: number }): void {
    const r = take(this.buckets.get(key), l, this.ports.clock.now().getTime());
    this.buckets.set(key, r.bucket);
    if (!r.allowed) throw new EngineError("RATE_LIMITED", "too many requests", r.retryAfterMs);
  }

  /** Saves what changed between `before` and `after`, and nothing else, onto the record as it stands. */
  private save(before: Merchant, after: Merchant, check?: (now: Merchant) => void): Promise<Merchant> {
    return this.store.updateMerchant(before.id, (now) => {
      check?.(now);
      return mergeMerchant(now, before, after);
    });
  }

  /* ---------- sessions ---------- */

  /** The launch limits (see EngineConfig). Counted from the project's own checkouts, so every server agrees. */
  private queues = new Map<string, Promise<unknown>>();
  /** Runs `fn` alone for `key` in this process, queued behind earlier calls. */
  private async oneAtATime<T>(key: string | null, fn: () => Promise<T>): Promise<T> {
    if (key === null) return fn();
    const before = this.queues.get(key) ?? Promise.resolve();
    const run = before.catch(() => {}).then(fn);
    this.queues.set(key, run);
    try {
      return await run;
    } finally {
      if (this.queues.get(key) === run) this.queues.delete(key);
    }
  }

  private dayTotal(recent: Session[], since: number): number {
    return recent.filter((x) => x.createdAt.getTime() >= since && x.state !== "expired").reduce((n, x) => n + x.amountCents, 0);
  }


  /** The limits that apply to a project, and whether a running total must be counted. */
  private limitsFor(m: Merchant): { max?: number; total?: { cents: number; windowMs: number; ids: string[]; what: "day" | "month" } } {
    if (m.limits) {
      const ids = m.limits.group.includes(m.id) ? m.limits.group : [m.id, ...m.limits.group];
      return { ...(m.limits.perCheckoutCents !== undefined ? { max: m.limits.perCheckoutCents } : {}), ...(m.limits.monthlyCents !== undefined ? { total: { cents: m.limits.monthlyCents, windowMs: MONTH_MS, ids, what: "month" as const } } : {}) };
    }
    const { maxCheckoutCents: max, dailyCheckoutCents: daily } = this.cfg;
    return { ...(max !== undefined ? { max } : {}), ...(daily !== undefined ? { total: { cents: daily, windowMs: 86_400_000, ids: [m.id], what: "day" as const } } : {}) };
  }

  /** What a project's business has asked for in checkouts in the window, or null if too many to count safely. */
  private async usedIn(ids: string[], windowMs: number): Promise<number | null> {
    const since = this.ports.clock.now().getTime() - windowMs;
    const SCAN = 10_000;
    let used = 0;
    for (const id of ids) {
      const recent = await this.store.sessionsFor(id, SCAN);
      // Rows come newest change first; fewer than asked for means every checkout of the window is here.
      if (recent.length >= SCAN && recent.every((x) => x.createdAt.getTime() >= since)) return null;
      used += this.dayTotal(recent, since);
    }
    return used;
  }

  private async checkLaunchLimits(m: Merchant, cents: number): Promise<void> {
    const { max, total } = this.limitsFor(m);
    if (max !== undefined && cents > max) throw new EngineError("INVALID_REQUEST", m.limits ? `a single checkout can be at most ${dollars(max)} at this business's verification level` : `a single checkout can be at most ${dollars(max)} for now`);
    if (!total) return;
    const used = await this.usedIn(total.ids, total.windowMs);
    const span = total.what === "day" ? "today's" : "this month's";
    if (used === null) throw new EngineError("INVALID_REQUEST", `this ${m.limits ? "business" : "project"} has reached ${span} checkout limit`);
    if (used + cents > total.cents)
      throw new EngineError("INVALID_REQUEST", m.limits ? `this business can take at most ${dollars(total.cents)} in checkouts over 30 days at its verification level; ${dollars(Math.max(0, total.cents - used))} is left` : `this project can take at most ${dollars(total.cents)} in checkouts a day for now; ${dollars(Math.max(0, total.cents - used))} is left`);
  }

  /** How much of its rolling limit a project's business has used, for the dashboard. */
  async limitUsage(merchantId: string): Promise<{ perCheckoutCents: number | null; totalCents: number | null; usedCents: number; window: "day" | "month" | null }> {
    const m = await this.merchant(merchantId);
    const { max, total } = this.limitsFor(m);
    const used = total ? ((await this.usedIn(total.ids, total.windowMs)) ?? total.cents) : 0;
    return { perCheckoutCents: max ?? null, totalCents: total?.cents ?? null, usedCents: used, window: total?.what ?? null };
  }

  /**
   * Sets a business's limits on every one of its projects, or takes them off (null) so the launch limits apply.
   * The caller passes all of the business's project ids.
   */
  async setBusinessLimits(merchantIds: string[], limits: { perCheckoutCents?: number; monthlyCents?: number } | null): Promise<void> {
    for (const v of [limits?.perCheckoutCents, limits?.monthlyCents]) if (v !== undefined && (!Number.isSafeInteger(v) || v < 100)) throw new EngineError("INVALID_REQUEST", "limits are whole cents, at least 100");
    const group = [...new Set(merchantIds)].sort();
    for (const id of group) {
      const m = await this.store.getMerchant(id);
      if (!m) throw new EngineError("NOT_FOUND", "no such project");
      const next: Merchant = { ...m };
      if (limits) next.limits = { ...(limits.perCheckoutCents !== undefined ? { perCheckoutCents: limits.perCheckoutCents } : {}), ...(limits.monthlyCents !== undefined ? { monthlyCents: limits.monthlyCents } : {}), group };
      else delete next.limits;
      await this.save(m, next);
    }
  }

  async createSession(apiKey: string, body: { amount_cents: number; reference: string; customer?: SessionCustomer }, idempotencyKey: string): Promise<{ id: string; checkout_url: string; client_token: string; expires_at: string; amount_cents: number; fee_cents?: number }> {
    let m = await this.authenticate(apiKey, "sessions:write");
    this.limit(`create:${m.id}`, LIMITS.createSession);
    if (!/^[A-Za-z0-9_.:-]{8,128}$/.test(idempotencyKey)) throw new EngineError("INVALID_REQUEST", "idempotency key must be 8 to 128 safe characters");
    const fp = requestFingerprint("POST", "/v1/sessions", body);
    const idemKey = `${m.id}:${idempotencyKey}`;
    const prior = checkIdempotency((await this.store.getIdempotency(idemKey)) ?? undefined, fp);
    if (prior.kind === "replay") return prior.response as Awaited<ReturnType<RecievrEngine["createSession"]>>;
    if (prior.kind === "conflict") throw new EngineError("IDEMPOTENCY_CONFLICT", "this idempotency key was used for a different request");
    if (!Number.isSafeInteger(body.amount_cents) || body.amount_cents < 100 || body.amount_cents > 100_000_000) throw new EngineError("INVALID_REQUEST", "amount_cents must be a whole number from 100 to 100000000");
    checkReference(body.reference);
    const customer = body.customer === undefined ? undefined : cleanCustomer(body.customer);
    const { s, tok } = await this.startSession(m, body.amount_cents, body.reference, customer ? { customer } : {});
    const response = this.sessionReply(s, tok.token);
    await this.store.putIdempotency(idemKey, { fingerprint: fp, response });
    return response;
  }

  private sessionReply(s: Session, token: string): { id: string; checkout_url: string; client_token: string; expires_at: string; amount_cents: number; fee_cents?: number } {
    return { id: s.id, checkout_url: `${this.cfg.checkoutBase}/?session=${s.id}#${token}`, client_token: token, expires_at: s.expiresAt.toISOString(), amount_cents: s.amountCents, ...(s.baseCents !== undefined ? { fee_cents: s.amountCents - s.baseCents } : {}) };
  }

  /** Makes and saves a checkout for a project, within its limits. The caller has checked the amount and reference. */
  private async startSession(m: Merchant, amountCents: number, reference: string, extra: Partial<Session> = {}): Promise<{ s: Session; tok: { token: string; hash: string } }> {
    const body = { amount_cents: amountCents, reference };
    // The day's limit is checked and the checkout saved one at a time per project in this process. Across
    // servers, each checkout is counted again after it is saved and withdrawn if the day is over: the last
    // checkout to count always sees every one that stayed, so together they never pass the limit.
    const total = this.limitsFor(m).total;
    return this.oneAtATime(total ? `limit:${total.ids.slice().sort()[0]}` : null, async () => {
    // When the customer pays the fee, the checkout asks for the price plus the fee; the business still receives its price.
    const charged = m.settings?.customerPaysFee ? withFee(body.amount_cents, this.cfg.feeBps, this.cfg.feeMinCents) : body.amount_cents;
    await this.checkLaunchLimits(m, charged);

    if (this.ports.vaults && m.vault === undefined) {
      // A company from before per-company wallets gets its own now.
      m = await this.save(m, { ...m, vault: await this.ports.vaults.next() });
    }
    const now = this.ports.clock.now();
    const id = this.ports.random.id("sess");
    const tok = newClientToken(this.cfg.livemode ? "live" : "test");
    const asset = settlementAsset(m.settlement.chain, this.symbolOf(m.settlement));
    const s: Session = {
      id,
      merchantId: m.id,
      reference: body.reference,
      amountCents: charged,
      ...(charged !== body.amount_cents ? { baseCents: body.amount_cents } : {}),
      settlementToken: asset,
      state: "open",
      createdAt: now,
      expiresAt: new Date(now.getTime() + (m.settings?.checkoutMinutes ? m.settings.checkoutMinutes * 60 : this.cfg.sessionSeconds) * 1000),
      clientTokenHash: tok.hash,
      ref: sessionRef(id),
      payTo: m.settlementXpub && this.ports.payTo ? await this.ports.payTo(m) : m.settlement.address,
      ...(m.vault !== undefined ? { vault: m.vault } : {}),
      deposits: [],
      routerEvents: [],
      duplicates: [],
      notes: [],
      history: [{ at: now, event: "created", state: "open" }],
      ...extra,
    };
    const version = await this.store.saveSession(s, null, []);
    if (total && ((await this.usedIn(total.ids, total.windowMs)) ?? Infinity) > total.cents) {
      const at = this.ports.clock.now();
      await this.store.saveSession({ ...s, state: "expired", history: [...s.history, { at, event: "window_closed_empty", state: "expired", note: `withdrawn: over the ${total.what}'s limit` }] }, version, []);
      throw new EngineError("INVALID_REQUEST", total.what === "day" ? "this project has reached today's checkout limit; it frees up over the next 24 hours" : "this business has reached its checkout limit for the last 30 days");
    }
    return { s, tok };
    });
  }

  /* ---------- payment links and invoices ---------- */

  /**
   * A payment link: a fixed amount anyone with the link can pay, each visit its own checkout. An invoice is a
   * link for one payment: every visit opens the same checkout until it is paid or runs out, then a fresh one
   * until one is paid.
   */
  async createLink(merchantId: string, input: LinkInput): Promise<PaymentLink> {
    const m = await this.merchant(merchantId);
    const cents = (x: unknown, what: string) => {
      if (!Number.isSafeInteger(x) || (x as number) < MIN_CENTS || (x as number) > MAX_CENTS) throw new EngineError("INVALID_REQUEST", `${what} is whole cents, from ${MIN_CENTS} to ${MAX_CENTS}`);
      return x as number;
    };
    const label = cleanLabel(input.label);
    if (!label) throw new EngineError("INVALID_REQUEST", "give the link a name customers will recognise");
    const once = !!input.once;
    let amountCents: number;
    let items: LinkItem[] | undefined;
    let custom: PaymentLink["custom"];
    if (input.items?.length) {
      if (!once) throw new EngineError("INVALID_REQUEST", "only an invoice has lines");
      if (input.items.length > LINK_LIMITS.items) throw new EngineError("INVALID_REQUEST", `an invoice can have up to ${LINK_LIMITS.items} lines`);
      items = input.items.map((it) => {
        const l = cleanLabel(it.label);
        if (!l) throw new EngineError("INVALID_REQUEST", "every line needs a description");
        if (!Number.isSafeInteger(it.quantity) || it.quantity < 1 || it.quantity > 10_000) throw new EngineError("INVALID_REQUEST", "a line's quantity is a whole number from 1 to 10000");
        if (!Number.isSafeInteger(it.unitCents) || it.unitCents < 1 || it.unitCents > MAX_CENTS) throw new EngineError("INVALID_REQUEST", "a line's price is whole cents");
        return { label: l, quantity: it.quantity, unitCents: it.unitCents };
      });
      amountCents = cents(items.reduce((t, it) => t + it.quantity * it.unitCents, 0), "the invoice total");
    } else if (input.custom) {
      if (once) throw new EngineError("INVALID_REQUEST", "an invoice has a set amount");
      const minCents = cents(input.custom.minCents, "the lowest amount");
      const maxCents = cents(input.custom.maxCents, "the highest amount");
      if (maxCents < minCents) throw new EngineError("INVALID_REQUEST", "the highest amount must be at least the lowest");
      custom = { minCents, maxCents };
      amountCents = input.amountCents ? cents(input.amountCents, "the suggested amount") : 0;
      if (amountCents && (amountCents < minCents || amountCents > maxCents)) throw new EngineError("INVALID_REQUEST", "the suggested amount must be between the lowest and highest");
    } else {
      amountCents = cents(input.amountCents, "the amount");
    }
    const now = this.ports.clock.now();
    const parts = input.parts && this.checkParts(input, once, amountCents, now);
    const partsTo = parts && input.partsTo ? this.checkEmail(input.partsTo) : undefined;
    const bill = input.bill && this.checkBill(input.bill, once, now, input.expiresAt);
    if (input.expiresAt !== undefined && (!(input.expiresAt instanceof Date) || Number.isNaN(input.expiresAt.getTime()) || input.expiresAt <= now || input.expiresAt.getTime() - now.getTime() > 366 * 86_400_000)) throw new EngineError("INVALID_REQUEST", "the end date must be in the next year");
    if (input.maxPayments !== undefined && (once || !Number.isSafeInteger(input.maxPayments) || input.maxPayments < 1 || input.maxPayments > LINK_LIMITS.maxPayments)) throw new EngineError("INVALID_REQUEST", `a payment limit is for a reusable link, from 1 to ${LINK_LIMITS.maxPayments}`);
    if (input.page && once) throw new EngineError("INVALID_REQUEST", "an invoice has no sale page");
    const page = input.page && checkPage(input.page);
    if (page) await this.ownImages(m.id, page.photos);
    // Without one, the name stands in, less any character a reference can't hold.
    const reference = input.reference?.trim() || label.normalize("NFKD").replace(/[^A-Za-z0-9 _.:#/@+=,()-]/g, "").replace(/\s+/g, " ").trim().slice(0, 100) || "Payment link";
    checkReference(reference);
    if (parts) checkReference(partReference({ reference, parts }));
    const live = (m.links ?? []).filter((l) => l.active);
    if (live.length >= LINK_LIMITS.perProject) throw new EngineError("INVALID_REQUEST", `a project can have up to ${LINK_LIMITS.perProject} active links`);
    const link: PaymentLink = {
      id: this.ports.random.id(this.cfg.livemode ? "plink" : "plinkt"),
      amountCents,
      ...(custom ? { custom } : {}),
      ...(items ? { items } : {}),
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      ...(input.maxPayments ? { maxPayments: input.maxPayments, paid: 0, tracked: [] } : {}),
      ...(bill ? { bill } : {}),
      ...(parts ? { parts } : {}),
      ...(partsTo ? { partsTo } : {}),
      ...(page ? { page } : {}),
      label,
      reference,
      once,
      active: true,
      createdAt: now,
      opened: 0,
    };
    await this.save(m, { ...m, links: [link, ...(m.links ?? [])].slice(0, LINK_LIMITS.kept) });
    await this.store.putIdempotency(`link:${link.id}`, { fingerprint: m.id, response: null });
    return this.shownLink(link);
  }

  private checkParts(input: LinkInput, once: boolean, total: number, now: Date): InvoicePart[] {
    const refuse = (why: string) => new EngineError("INVALID_REQUEST", why);
    const parts = input.parts ?? [];
    if (!once) throw refuse("only an invoice can be paid in parts");
    if (parts.length < 2 || parts.length > LINK_LIMITS.parts) throw refuse(`an invoice can be split into 2 to ${LINK_LIMITS.parts} parts`);
    if (input.expiresAt) throw refuse("an invoice paid in parts can't have an end date");
    const out = parts.map((p, i) => {
      const label = cleanLabel(p.label);
      if (!label) throw refuse("every part needs a name");
      if (!Number.isSafeInteger(p.amountCents) || p.amountCents < MIN_CENTS) throw refuse(`every part is at least ${dollars(MIN_CENTS)}`);
      return { label, amountCents: p.amountCents, ...(i === 0 ? { askedAt: now } : {}) };
    });
    if (out.reduce((t, p) => t + p.amountCents, 0) !== total) throw refuse("the parts must add up to the invoice total");
    return out;
  }

  /**
   * Asks for the next part of an invoice. Refused until the part before it has really been paid: read from its
   * checkout, not from a flag. Asking twice can't send a part twice, because the second ask finds it unpaid.
   */
  async askNextPart(merchantId: string, linkId: string, input: { to?: string; dueAt?: Date } = {}): Promise<{ link: PaymentLink; to?: string }> {
    return this.oneAtATime(`link:${linkId}`, async () => {
      const refuse = (why: string) => new EngineError("INVALID_REQUEST", why);
      const m = await this.merchant(merchantId);
      const link = (m.links ?? []).find((l) => l.id === linkId);
      if (!link?.parts) throw new EngineError("NOT_FOUND", "no such invoice");
      if (m.pausedAt) throw refuse("this project is paused");
      if (!link.active) throw refuse("turn this invoice on first");
      const i = partDue(link);
      const next = link.parts[i + 1];
      if (!next) throw refuse("every part has been asked for");
      if (!(await this.partDone(m, link.parts[i] as InvoicePart))) throw refuse("the part before this one hasn't been paid yet");
      const now = this.ports.clock.now();
      const to = input.to ? this.checkEmail(input.to) : link.partsTo;
      if (input.dueAt && !to) throw refuse("add an email address to send reminders to");
      const { bill: old, open: _open, partsTo: _to, ...rest } = link;
      // A customer who stopped reminders for this invoice stays unbothered.
      const bill = old?.ended === "customer" ? old : input.dueAt && to ? this.checkBill({ to, dueAt: input.dueAt }, true, now) : undefined;
      const saved: PaymentLink = {
        ...rest,
        parts: link.parts.map((p, j) => (j === i + 1 ? { ...p, askedAt: now } : p)),
        ...(bill ? { bill } : {}),
        // Kept only while there's another part to send.
        ...(to && i + 2 < link.parts.length ? { partsTo: to } : {}),
      };
      await this.save(m, { ...m, links: (m.links ?? []).map((l) => (l.id === linkId ? saved : l)) }, (now) => {
        // Another server may have asked while this one was looking: the customer gets one email, not two.
        const cur = (now.links ?? []).find((l) => l.id === linkId);
        if (cur?.parts?.[i + 1]?.askedAt) throw refuse("this part has just been asked for");
        if (!cur?.active) throw refuse("turn this invoice on first");
      });
      return { link: await this.shownLink(saved), ...(to ? { to } : {}) };
    });
  }

  /**
   * A part's checkouts worth remembering. Once there are many, ones that ended unpaid and whose address is no longer
   * watched go, so a link opened over and over can't grow the business's record without end.
   */
  private stillMatters(tried: string[], read: Session[]): string[] {
    if (tried.length < 50) return tried;
    const gone = this.ports.clock.now().getTime() - (this.cfg.lateWindowSeconds + 86_400) * 1000;
    const drop = new Set(read.filter((s) => s.deposits.length === 0 && s.state === "expired" && s.expiresAt.getTime() < gone).map((s) => s.id));
    return tried.filter((id) => !drop.has(id));
  }
  private async partSessions(p: InvoicePart): Promise<Session[]> {
    return (await Promise.all((p.tried ?? []).map((id) => this.store.getSession(id)))).flatMap((x) => (x ? [x.value] : []));
  }
  /** Confirmed, past any review, and not given back. */
  private async partDone(m: Merchant, p: InvoicePart): Promise<boolean> {
    return (await this.partSessions(p)).some((s) => s.merchantId === m.id && DONE_STATES.has(s.state) && (s.refunds ?? []).filter((r) => r.status === "confirmed").reduce((t, r) => t + r.amountCents, 0) < s.amountCents);
  }
  private static stateOf(all: Session[]): "paid" | "paying" | "unpaid" {
    if (all.some((s) => PAID_STATES.has(s.state))) return "paid";
    return all.some((s) => s.deposits.length > 0 && s.state !== "refunded") ? "paying" : "unpaid";
  }

  /** A link as its business sees it: no checkout tokens, and each part with where it stands. */
  private async shownLink({ open: _open, tracked: _tracked, ...l }: PaymentLink): Promise<PaymentLink> {
    if (!l.parts) return l;
    const parts = await Promise.all(
      l.parts.map(async ({ tried, ...p }) => {
        if (!p.askedAt) return { ...p, state: "later" as const };
        const all = await this.partSessions({ ...p, ...(tried ? { tried } : {}) });
        const st = RecievrEngine.stateOf(all);
        // Under review counts as on its way here: the next part can't be asked for yet.
        return { ...p, state: st === "unpaid" ? ("due" as const) : st === "paid" && all.some((s) => DONE_STATES.has(s.state)) ? ("paid" as const) : ("paying" as const) };
      }),
    );
    return { ...l, parts };
  }

  /* ---------- billing plans ---------- */

  async createPlan(merchantId: string, input: PlanInput): Promise<BillingPlan> {
    return this.oneAtATime(`billing:${merchantId}`, () => this.addPlan(merchantId, input));
  }
  private async addPlan(merchantId: string, input: PlanInput): Promise<BillingPlan> {
    const m = await this.merchant(merchantId);
    const label = cleanLabel(input.label);
    if (!label) throw new EngineError("INVALID_REQUEST", "give the plan a name the customer will recognise");
    if (input.every !== "week" && input.every !== "month") throw new EngineError("INVALID_REQUEST", "a plan bills every week or every month");
    const customer = typeof input.customer === "string" ? input.customer.trim().toLowerCase() : "";
    if (customer.length > 254 || !EMAIL_RE.test(customer)) throw new EngineError("INVALID_REQUEST", "the customer's email address doesn't look right");
    const dueDays = input.dueDays ?? 7;
    if (!Number.isSafeInteger(dueDays) || dueDays < 1 || dueDays > PLAN_LIMITS.maxDueDays) throw new EngineError("INVALID_REQUEST", `the customer has from 1 to ${PLAN_LIMITS.maxDueDays} days to pay`);
    if (input.every === "week" && dueDays > 7) throw new EngineError("INVALID_REQUEST", "a weekly plan gives up to 7 days to pay");
    if (input.maxInvoices !== undefined && (!Number.isSafeInteger(input.maxInvoices) || input.maxInvoices < 1 || input.maxInvoices > 520)) throw new EngineError("INVALID_REQUEST", "a plan can stop after 1 to 520 invoices");
    const now = this.ports.clock.now();
    const startAt = input.startAt ?? now;
    if (!(startAt instanceof Date) || Number.isNaN(startAt.getTime()) || startAt.getTime() < now.getTime() - 60_000 || startAt.getTime() - now.getTime() > 366 * 86_400_000) throw new EngineError("INVALID_REQUEST", "the first invoice goes out within the next year");
    // The amount and lines are checked exactly as an invoice's are, so a plan can never send one that would be refused.
    const shape = this.checkInvoiceShape(input);
    if ((m.plans ?? []).filter((x) => x.active).length >= PLAN_LIMITS.perProject) throw new EngineError("INVALID_REQUEST", `a project can have up to ${PLAN_LIMITS.perProject} active plans`);
    const plan: BillingPlan = {
      id: this.ports.random.id(this.cfg.livemode ? "plan" : "plant"),
      label,
      ...(shape.items ? { items: shape.items } : {}),
      amountCents: shape.amountCents,
      every: input.every,
      customer,
      dueDays,
      nextAt: startAt,
      anchorDay: startAt.getUTCDate(),
      active: true,
      createdAt: now,
      issued: 0,
      invoices: [],
      ...(input.maxInvoices ? { maxInvoices: input.maxInvoices } : {}),
    };
    await this.save(m, { ...m, plans: [plan, ...(m.plans ?? [])].slice(0, PLAN_LIMITS.perProject * 2) });
    return plan;
  }

  async plans(merchantId: string): Promise<BillingPlan[]> {
    return (await this.merchant(merchantId)).plans ?? [];
  }

  /** Stops a plan: no more invoices. Ones already sent can still be paid. Stopping is final; make a new plan to start again. */
  async cancelPlan(merchantId: string, planId: string): Promise<BillingPlan> {
    return this.oneAtATime(`billing:${merchantId}`, () => this.stopPlan(merchantId, planId));
  }
  private async stopPlan(merchantId: string, planId: string): Promise<BillingPlan> {
    const m = await this.merchant(merchantId);
    const plan = (m.plans ?? []).find((x) => x.id === planId);
    if (!plan) throw new EngineError("NOT_FOUND", "no such plan");
    const next = { ...plan, active: false };
    await this.save(m, { ...m, plans: (m.plans ?? []).map((x) => (x.id === planId ? next : x)) });
    return next;
  }

  private checkInvoiceShape(input: { amountCents?: number; items?: LinkItem[] }): { amountCents: number; items?: LinkItem[] } {
    const cents = (x: unknown, what: string) => {
      if (!Number.isSafeInteger(x) || (x as number) < MIN_CENTS || (x as number) > MAX_CENTS) throw new EngineError("INVALID_REQUEST", `${what} is whole cents, from ${MIN_CENTS} to ${MAX_CENTS}`);
      return x as number;
    };
    if (!input.items?.length) return { amountCents: cents(input.amountCents, "the amount") };
    if (input.items.length > LINK_LIMITS.items) throw new EngineError("INVALID_REQUEST", `an invoice can have up to ${LINK_LIMITS.items} lines`);
    const items = input.items.map((it) => {
      const l = cleanLabel(it.label);
      if (!l) throw new EngineError("INVALID_REQUEST", "every line needs a description");
      if (!Number.isSafeInteger(it.quantity) || it.quantity < 1 || it.quantity > 10_000) throw new EngineError("INVALID_REQUEST", "a line's quantity is a whole number from 1 to 10000");
      if (!Number.isSafeInteger(it.unitCents) || it.unitCents < 1 || it.unitCents > MAX_CENTS) throw new EngineError("INVALID_REQUEST", "a line's price is whole cents");
      return { label: l, quantity: it.quantity, unitCents: it.unitCents };
    });
    return { items, amountCents: cents(items.reduce((t, it) => t + it.quantity * it.unitCents, 0), "the invoice total") };
  }

  /**
   * The billing job: sends each plan's invoice when it's due, and marks sent invoices paid or overdue, with a
   * webhook for each. Run by one server at a time. Each invoice is claimed under its own number before it's made,
   * so a run that's repeated or overlaps another never sends the same invoice twice.
   */
  async runBilling(): Promise<BillingRun> {
    const run: BillingRun = { issued: [], paid: 0, overdue: 0 };
    for (const listed of await this.store.listMerchants()) {
      if (!listed.plans?.length) continue;
      await this.oneAtATime(`billing:${listed.id}`, async () => {
        let m = await this.merchant(listed.id);
        const now = this.ports.clock.now();
        // Paid or overdue: read from the checkouts each invoice's link started, not from any flag.
        const recent = await this.store.sessionsFor(m.id, 500);
        const paidLinks = new Set(recent.filter((s) => s.linkId && PAID_STATES.has(s.state)).map((s) => s.linkId as string));
        // A busy project's invoice can be older than those: its own checkout is asked too.
        for (const inv of (m.plans ?? []).flatMap((x) => x.invoices)) {
          if (inv.state === "paid" || paidLinks.has(inv.linkId)) continue;
          const l = (m.links ?? []).find((x) => x.id === inv.linkId);
          if (l && (await this.invoiceState(m, l, [])) === "paid") paidLinks.add(l.id);
        }
        const events: { type: WebhookEventType; data: Record<string, unknown> }[] = [];
        const plans: BillingPlan[] = [];
        for (const plan of m.plans ?? []) {
          const invoices = plan.invoices.map((inv) => {
            if (inv.state !== "paid" && paidLinks.has(inv.linkId)) {
              run.paid++;
              events.push({ type: "billing.invoice_paid", data: planEvent(plan, inv) });
              return { ...inv, state: "paid" as const };
            }
            if (inv.state === "open" && now >= inv.dueAt) {
              run.overdue++;
              events.push({ type: "billing.invoice_overdue", data: planEvent(plan, inv) });
              return { ...inv, state: "overdue" as const };
            }
            return inv;
          });
          plans.push({ ...plan, invoices });
        }
        if (events.length) {
          m = await this.save(m, { ...m, plans });
          for (const e of events) await this.notify(m, e.type, e.data);
        }

        if (m.pausedAt) return;
        for (const plan of m.plans ?? []) {
          if (!plan.active || now < plan.nextAt) continue;
          const number = plan.issued + 1;
          const claim = `plan-invoice:${plan.id}:${number}`;
          // A claim names the invoice's link once it's made. Found with a link, an earlier run made it but stopped
          // before recording it: that link is recorded, never a second one. Found without, the earlier try failed
          // before making anything: after 10 minutes it is tried again.
          const held = (await this.store.getIdempotency(claim))?.response as { linkId?: string; at?: number } | null | undefined;
          let link: PaymentLink | undefined;
          if (held?.linkId) link = (m.links ?? []).find((l) => l.id === held.linkId);
          else if (held && now.getTime() - (held.at ?? 0) < 10 * 60_000) continue;
          const dueAt = new Date(now.getTime() + plan.dueDays * 86_400_000);
          if (!link) {
            await this.store.putIdempotency(claim, { fingerprint: m.id, response: { at: now.getTime() } });
            const ref = `${plan.label.normalize("NFKD").replace(/[^A-Za-z0-9 _.:#/@+=,()-]/g, "").replace(/\s+/g, " ").trim().slice(0, 80) || "Invoice"} #${number}`;
            try {
              link = await this.createLink(m.id, {
                label: `${plan.label} (${number})`.slice(0, 120),
                reference: ref,
                once: true,
                ...(plan.items ? { items: plan.items } : { amountCents: plan.amountCents }),
                // Payable for a while after it's overdue, so a late customer can still pay the same invoice.
                expiresAt: new Date(dueAt.getTime() + 30 * 86_400_000),
                bill: { to: plan.customer, dueAt },
              });
            } catch (err) {
              console.error(`[recievr] plan ${plan.id} couldn't make invoice ${number}: ${(err as Error).message}`);
              continue;
            }
            await this.store.putIdempotency(claim, { fingerprint: m.id, response: { linkId: link.id, at: now.getTime() } });
            m = await this.merchant(m.id);
          }
          const invoice: PlanInvoice = { number, linkId: link.id, issuedAt: link.createdAt, dueAt: held?.linkId && link.expiresAt ? new Date(link.expiresAt.getTime() - 30 * 86_400_000) : dueAt, state: "open" };
          // The next date follows the plan's own schedule, not the run, so a late run doesn't drift it.
          let nextAt = plan.nextAt;
          while (nextAt <= now) nextAt = nextPeriod(nextAt, plan.every, plan.anchorDay);
          const done = plan.maxInvoices !== undefined && number >= plan.maxInvoices;
          const fresh = await this.merchant(m.id);
          // Read again: the plan may have been stopped while its invoice was made, and that must stick.
          const cur = (fresh.plans ?? []).find((x) => x.id === plan.id) ?? plan;
          const updated: BillingPlan = { ...cur, issued: number, nextAt, invoices: [invoice, ...cur.invoices].slice(0, PLAN_LIMITS.kept), active: cur.active && !done };
          m = await this.save(fresh, { ...fresh, plans: (fresh.plans ?? []).map((x) => (x.id === plan.id ? updated : x)) });
          await this.notify(m, "billing.invoice_sent", planEvent(updated, invoice));
          run.issued.push({ merchant: m, plan: updated, link, invoice });
        }
      });
    }
    return run;
  }

  private checkEmail(x: unknown): string {
    const to = typeof x === "string" ? x.trim().toLowerCase() : "";
    if (!EMAIL_RE.test(to) || to.length > 254) throw new EngineError("INVALID_REQUEST", "that isn't an email address");
    return to;
  }
  private checkBill(b: { to: string; dueAt: Date }, once: boolean, now: Date, expiresAt?: Date): InvoiceBill {
    if (!once) throw new EngineError("INVALID_REQUEST", "only an invoice can send reminders");
    const to = this.checkEmail(b.to);
    if (!(b.dueAt instanceof Date) || Number.isNaN(b.dueAt.getTime()) || b.dueAt <= now || b.dueAt.getTime() - now.getTime() > 366 * 86_400_000) throw new EngineError("INVALID_REQUEST", "the due date must be in the next year");
    if (expiresAt && expiresAt < b.dueAt) throw new EngineError("INVALID_REQUEST", "the invoice can't close before it's due");
    return { to, dueAt: b.dueAt, sent: [] };
  }

  /** Where an invoice stands, read from its checkouts: "paying" is money on its way, or part of it here. */
  private async invoiceState(m: Merchant, link: PaymentLink, recent: Session[]): Promise<"paid" | "paying" | "unpaid"> {
    // In parts, the invoice stands where its due part stands: a paid deposit doesn't make the balance paid.
    if (link.parts) return RecievrEngine.stateOf(await this.partSessions(link.parts[partDue(link)] as InvoicePart));
    const all = recent.filter((s) => s.linkId === link.id);
    const open = link.open && (await this.store.getSession(link.open.sessionId))?.value;
    if (open && open.merchantId === m.id) all.push(open);
    return RecievrEngine.stateOf(all);
  }

  /**
   * The reminders due now. Each is recorded before it's returned, so a repeated or crashed run may miss one but
   * never sends it twice. Never sent for an invoice that's paid, being paid, closed, switched off or in a paused
   * project. After downtime only the latest is sent, not every one that was missed.
   */
  async dueReminders(): Promise<Reminder[]> {
    const out: Reminder[] = [];
    for (const listed of await this.store.listMerchants()) {
      const waiting = (listed.links ?? []).filter((l) => l.bill && !l.bill.ended);
      if (!waiting.length || listed.pausedAt) continue;
      const recent = await this.store.sessionsFor(listed.id, 500);
      for (const { id } of waiting) {
        const r = await this.changeBill(listed.id, id, async (m, link, bill) => {
          const now = this.ports.clock.now();
          const state = await this.invoiceState(m, link, recent);
          if (state === "paid") return { next: endBill(bill, "paid") };
          if (state === "paying" || !link.active) return null;
          if (link.expiresAt && link.expiresAt <= now) return { next: endBill(bill, "done") };
          const part = link.parts?.[partDue(link)];
          const asked = part?.askedAt ?? link.createdAt;
          const at = (d: number) => bill.dueAt.getTime() + d * DAY_MS;
          // A reminder dated before the invoice was made, or a day after it, would only nag.
          const due = REMINDER_DAYS.filter((d) => at(d) <= now.getTime() && at(d) > asked.getTime() + DAY_MS && !bill.sent.includes(d));
          const day = due.at(-1);
          if (day === undefined) return null;
          const sent = [...bill.sent, ...due];
          const next = day === REMINDER_DAYS.at(-1) ? endBill({ ...bill, sent }, "done") : { ...bill, sent };
          return { next, reminder: { link, to: bill.to as string, dueAt: bill.dueAt, day, amountCents: part?.amountCents ?? link.amountCents, reference: partReference(link) } };
        });
        if (r?.reminder) out.push({ merchant: r.merchant, ...r.reminder });
      }
    }
    return out;
  }

  /** Reads an invoice's reminders afresh, one change at a time, and saves what `fn` decides. */
  private async changeBill(merchantId: string, linkId: string, fn: (m: Merchant, link: PaymentLink, bill: InvoiceBill) => Promise<{ next: InvoiceBill; reminder?: Omit<Reminder, "merchant"> } | null>) {
    return this.oneAtATime(`link:${linkId}`, async () => {
      const m = await this.merchant(merchantId);
      const link = (m.links ?? []).find((l) => l.id === linkId);
      if (!link?.bill || link.bill.ended) return null;
      const r = await fn(m, link, link.bill);
      if (!r) return null;
      const merchant: Merchant = { ...m, links: (m.links ?? []).map((l) => (l.id === linkId ? { ...l, bill: r.next } : l)) };
      await this.save(m, merchant);
      return { ...r, merchant };
    });
  }

  /** The business stops an invoice's reminders. Final, like the customer's own choice. */
  async stopReminders(merchantId: string, linkId: string): Promise<PaymentLink> {
    await this.changeBill(merchantId, linkId, async (_m, _l, bill) => ({ next: endBill(bill, "business") }));
    const link = (await this.links(merchantId)).find((l) => l.id === linkId);
    if (!link) throw new EngineError("NOT_FOUND", "no such link");
    return link;
  }

  /** The customer stops the reminders for one invoice, from the link in the email. The invoice can still be paid. */
  async customerStopsReminders(linkId: string, visitor: string): Promise<{ merchantName: string }> {
    this.limit(`link-visitor:${visitor}`, LINK_LIMITS.perVisitor);
    const { m } = await this.openableLink(linkId);
    await this.changeBill(m.id, linkId, async (_m, _l, bill) => ({ next: endBill(bill, "customer") }));
    return { merchantName: m.name };
  }

  /* ---------- income record ---------- */

  /** Makes a link to this business's monthly income, for someone it wants to show. Ends by itself. */
  async shareIncome(merchantId: string, input: { label: string; months: number; days: number }): Promise<{ share: Omit<IncomeShare, "secret">; url: string }> {
    const label = cleanLabel(input.label);
    if (!label) throw new EngineError("INVALID_REQUEST", "say who it's for");
    if (!INCOME_LIMITS.months.includes(input.months)) throw new EngineError("INVALID_REQUEST", "choose 3, 6 or 12 months");
    if (!Number.isSafeInteger(input.days) || input.days < 1 || input.days > INCOME_LIMITS.maxDays) throw new EngineError("INVALID_REQUEST", `it can stay open from 1 to ${INCOME_LIMITS.maxDays} days`);
    return this.oneAtATime(`income:${merchantId}`, async () => {
      const m = await this.merchant(merchantId);
      const now = this.ports.clock.now();
      const live = (m.incomeShares ?? []).filter((x) => x.expiresAt > now);
      if (live.length >= INCOME_LIMITS.shares) throw new EngineError("INVALID_REQUEST", `up to ${INCOME_LIMITS.shares} can be shared at once; turn one off first`);
      const share: IncomeShare = { id: this.ports.random.id(this.cfg.livemode ? "inc" : "inct"), label, months: input.months, createdAt: now, expiresAt: new Date(now.getTime() + input.days * DAY_MS), secret: randomBytes(24).toString("base64url") };
      await this.save(m, { ...m, incomeShares: [share, ...live] });
      return this.incomeView(m.id, share);
    });
  }

  async incomeShares(merchantId: string): Promise<{ share: Omit<IncomeShare, "secret">; url: string }[]> {
    const now = this.ports.clock.now();
    return ((await this.merchant(merchantId)).incomeShares ?? []).filter((x) => x.expiresAt > now).map((x) => this.incomeView(merchantId, x));
  }

  async unshareIncome(merchantId: string, shareId: string): Promise<void> {
    await this.oneAtATime(`income:${merchantId}`, async () => {
      const m = await this.merchant(merchantId);
      if (!(m.incomeShares ?? []).some((x) => x.id === shareId)) throw new EngineError("NOT_FOUND", "nothing shared under this id");
      await this.save(m, { ...m, incomeShares: (m.incomeShares ?? []).filter((x) => x.id !== shareId) });
    });
  }

  private incomeView(merchantId: string, { secret, ...share }: IncomeShare) {
    return { share, url: `${this.cfg.checkoutBase.replace(/[/]+$/, "")}/i/${merchantId}.${share.id}.${secret}` };
  }

  /** What an income link shows, added up afresh from the payments themselves each time. */
  async incomeRecord(token: string, visitor: string): Promise<IncomeRecord> {
    this.limit(`income-visitor:${visitor}`, INCOME_RATE);
    const t = INCOME_TOKEN.exec(token);
    const m = t && (await this.store.getMerchant(t[1] as string));
    const share = m?.incomeShares?.find((x) => x.id === t?.[2]);
    const want = Buffer.from(share?.secret ?? "");
    const given = Buffer.from(t?.[3] ?? "");
    const now = this.ports.clock.now();
    if (!m || !share || !want.length || want.length !== given.length || !timingSafeEqual(want, given) || share.expiresAt <= now) throw new EngineError("NOT_FOUND", "no such record");
    this.limit(`income:${share.id}`, INCOME_RATE);
    const all = await this.store.sessionsFor(m.id, INCOME_LIMITS.payments + 1);
    // A total that leaves payments out would be wrong, and nobody could tell.
    if (all.length > INCOME_LIMITS.payments) throw new EngineError("SESSION_CLOSED", "too many payments to add up here");
    const months = Array.from({ length: share.months }, (_, i) => ({ month: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1)).toISOString().slice(0, 7), payments: 0, receivedCents: 0, refundedCents: 0 }));
    const by = new Map(months.map((x) => [x.month, x]));
    const payers = new Map<string, number>();
    for (const s of all) {
      if (!DONE_STATES.has(s.state) || isWaiting(s)) continue; // Waiting in the contract isn't income yet.
      const at = s.history.find((h) => DONE_STATES.has(h.state))?.at;
      const row = at && by.get(new Date(at).toISOString().slice(0, 7));
      if (!row) continue;
      row.payments++;
      row.receivedCents += s.amountCents;
      // Money a bank is taking back isn't income.
      row.refundedCents += s.card?.paid?.disputed ? s.amountCents : Math.min(s.amountCents, refundedCents(s, false));
      const who = s.deposits[0]?.senders[0]?.toLowerCase() ?? `unknown:${s.id}`;
      payers.set(who, (payers.get(who) ?? 0) + s.amountCents);
    }
    const sum = (k: "payments" | "receivedCents" | "refundedCents") => months.reduce((a, x) => a + x[k], 0);
    const receivedCents = sum("receivedCents");
    return {
      merchantName: m.name,
      merchantDomain: m.domain,
      months,
      receivedCents,
      refundedCents: sum("refundedCents"),
      payments: sum("payments"),
      payers: payers.size,
      topPayerBps: receivedCents ? Math.round((Math.max(...payers.values()) / receivedCents) * 10_000) : 0,
      checkedAt: now,
      expiresAt: share.expiresAt,
      testMode: !this.cfg.livemode,
    };
  }

  /* ---------- proof of payment ---------- */

  /**
   * A link that proves a payment. A screenshot can be faked; this page is ours and reads the payment again each
   * time it's opened, so a refund or a payment that fell through shows there too. Made only once it's paid.
   */
  async proofLink(clientToken: string): Promise<{ url: string }> {
    return this.makeProof(await this.sessionIdByToken(clientToken));
  }
  async proofLinkFor(merchantId: string, sessionId: string): Promise<{ url: string }> {
    const s = await this.sessionFor(merchantId, sessionId);
    if (!s) throw new EngineError("NOT_FOUND", "payment not found");
    return this.makeProof(s.id);
  }
  private async makeProof(sessionId: string): Promise<{ url: string }> {
    const s = await this.mutate(sessionId, (x) => {
      if (x.proof) return false;
      if (!DONE_STATES.has(x.state)) throw new EngineError("SESSION_CLOSED", "there's proof of a payment once it's confirmed");
      x.proof = randomBytes(24).toString("base64url");
    });
    const secret = s?.proof ?? (await this.store.getSession(sessionId))?.value.proof;
    if (!secret) throw new EngineError("NOT_FOUND", "payment not found");
    return { url: `${this.cfg.checkoutBase.replace(/[/]+$/, "")}/p/${sessionId}.${this.cfg.livemode ? "prf" : "prft"}_${secret}` };
  }

  /** What a proof link shows. The same answer for every wrong link, compared in constant time. */
  async proof(token: string, visitor: string): Promise<PaymentProof> {
    this.limit(`proof-visitor:${visitor}`, PROOF_LIMIT);
    const t = PROOF_TOKEN.exec(token);
    const s = t && (await this.store.getSession(t[1] as string))?.value;
    const want = Buffer.from(s?.proof ?? "");
    const given = Buffer.from(t?.[2] ?? "");
    const m = s && want.length > 0 && want.length === given.length && timingSafeEqual(want, given) ? await this.store.getMerchant(s.merchantId) : null;
    if (!s || !m) throw new EngineError("NOT_FOUND", "no such payment");
    const r = this.receiptMail("", s, m);
    // Returning what was overpaid isn't a refund of the order.
    const extra = Math.max(0, (s.receivedCents ?? 0) - s.amountCents);
    const back = Math.max(0, refundedCents(s, false) - extra);
    // "failed" is a payout to the business that needs a person: the customer's own payment was still confirmed.
    const paid = DONE_STATES.has(s.state) || (s.state === "failed" && s.history.some((h) => DONE_STATES.has(h.state)));
    const state = s.state === "refunded" || (paid && back >= s.amountCents) ? "refunded" : s.state === "held" ? "checking" : !paid ? "not_paid" : back > 0 ? "part_refunded" : "paid";
    return {
      state,
      merchantName: r.merchantName,
      merchantDomain: r.merchantDomain,
      reference: r.reference,
      amountCents: r.amountCents,
      refundedCents: back,
      ...(paid ? { paidAt: r.paidAt, ...(r.paidWith ? { paidWith: r.paidWith } : {}), ...(r.byCard ? { byCard: true as const } : {}), ...(r.txHash ? { txHash: r.txHash } : {}), ...(r.chain ? { chain: r.chain } : {}) } : {}),
      checkedAt: this.ports.clock.now(),
      testMode: r.testMode,
    };
  }

  /** What a visitor sees before paying: enough to choose an amount, nothing about the business's other links. */
  async linkInfo(linkId: string): Promise<{ label: string; merchantName: string; merchantDomain: string; amountCents: number; custom?: { minCents: number; maxCents: number }; page?: SalePage; profile?: ShopProfile; color?: string; feeAdded: boolean }> {
    const { m, link } = await this.openableLink(linkId);
    return { label: link.label, merchantName: m.name, merchantDomain: m.domain, amountCents: link.amountCents, ...(link.custom ? { custom: link.custom } : {}), ...(link.page ? { page: link.page } : {}), ...(m.profile ? { profile: m.profile } : {}), ...(m.settings?.color ? { color: m.settings.color } : {}), feeAdded: !!m.settings?.customerPaysFee };
  }

  /* ---------- sale pages: pictures and the business's own look ---------- */

  /** Keeps a picture for this project's pages. Ones never used, or no longer used, go a day later. */
  async addImage(merchantId: string, data: Uint8Array): Promise<{ id: string }> {
    this.limit(`image:${merchantId}`, IMAGE_LIMIT);
    const clean = cleanJpeg(data);
    return this.oneAtATime(`images:${merchantId}`, async () => {
      const m = await this.merchant(merchantId);
      const now = this.ports.clock.now();
      const used = new Set([m.profile?.logo, ...(m.links ?? []).flatMap((l) => l.page?.photos ?? [])]);
      const have = await this.store.imagesFor(m.id);
      const old = have.filter((i) => !used.has(i.id) && now.getTime() - i.createdAt.getTime() > IMAGE_LIMITS.orphanMs).map((i) => i.id);
      await this.store.deleteImages(m.id, old);
      if (have.length - old.length >= IMAGE_LIMITS.perProject) throw new EngineError("INVALID_REQUEST", `A project can keep up to ${IMAGE_LIMITS.perProject} pictures. Take some off old sale pages first.`);
      const id = this.ports.random.id(this.cfg.livemode ? "img" : "imgt");
      await this.store.putImage({ id, merchantId: m.id, data: clean, createdAt: now });
      return { id };
    });
  }

  /** A picture for a public page: only while its project is running and still shows it. */
  async publicImage(id: string): Promise<Uint8Array | null> {
    const i = typeof id === "string" && IMAGE_ID.test(id) ? await this.store.getImage(id) : null;
    const m = i && (await this.store.getMerchant(i.merchantId));
    if (!i || !m || m.pausedAt) return null;
    return m.profile?.logo === id || (m.links ?? []).some((l) => l.active && l.page?.photos.includes(id)) ? i.data : null;
  }

  /** One of the project's own pictures, used yet or not, for its dashboard. */
  async imageFor(merchantId: string, id: string): Promise<Uint8Array | null> {
    const i = typeof id === "string" && IMAGE_ID.test(id) ? await this.store.getImage(id) : null;
    return i?.merchantId === merchantId ? i.data : null;
  }

  /** Where to send what was bought: only once the payment is confirmed. */
  /**
   * Deletes buyers' delivery details DELIVERY_DAYS after they paid. Settled payments are read in the order they
   * finished, from where the last run stopped, so each is looked at about once.
   */
  async forgetDeliveries(batch = 200): Promise<number> {
    const due = this.ports.clock.now().getTime() - DELIVERY_DAYS * 86_400_000;
    let gone = 0;
    const at = await this.store.getCursor("forget:deliveries");
    let after = at === null ? null : { at, id: "" };
    for (;;) {
      const page = await this.store.settledSince(after, batch);
      for (const id of page.ids) {
        const s = (await this.store.getSession(id))?.value;
        if (!s) continue;
        const paid = s.history.filter((h) => h.event === "payment_confirmed").at(-1)?.at ?? s.createdAt;
        if (paid.getTime() > due) return gone;
        if (!s.delivery) continue;
        await this.mutate(id, (x) => void delete x.delivery);
        gone++;
      }
      if (!page.next || page.ids.length < batch) return gone;
      await this.store.setCursor("forget:deliveries", page.next.at);
      after = page.next;
    }
  }

  deliveryOf(s: Session): Delivery | null {
    return s.delivery && s.history.some((h) => DONE_STATES.has(h.state)) ? s.delivery : null;
  }

  private async ownImages(merchantId: string, ids: string[]): Promise<void> {
    if (!ids.length) return;
    const have = new Set((await this.store.imagesFor(merchantId)).map((i) => i.id));
    if (ids.some((x) => !have.has(x))) throw new EngineError("INVALID_REQUEST", "Add that picture again.");
  }

  async setProfile(merchantId: string, input: ShopProfile): Promise<Merchant> {
    const m = await this.merchant(merchantId);
    const profile = checkProfile(input);
    await this.ownImages(m.id, profile.logo ? [profile.logo] : []);
    const { profile: _was, ...rest } = m;
    return this.save(m, Object.keys(profile).length ? { ...rest, profile } : rest);
  }

  /** Changes what a sale page says and shows. The price and name stay: a buyer may have the link open. */
  async setLinkPage(merchantId: string, linkId: string, input: { description?: string; photos?: string[]; delivery?: boolean }): Promise<PaymentLink> {
    const m = await this.merchant(merchantId);
    const link = (m.links ?? []).find((l) => l.id === linkId);
    if (!link?.page) throw new EngineError("NOT_FOUND", "no such sale page");
    const page = checkPage(input);
    await this.ownImages(m.id, page.photos);
    const next = { ...link, page };
    await this.save(m, { ...m, links: (m.links ?? []).map((l) => (l.id === linkId ? next : l)) });
    return this.shownLink(next);
  }

  private async openableLink(linkId: string): Promise<{ m: Merchant; link: PaymentLink }> {
    if (typeof linkId !== "string" || !/^plinkt?_[A-Za-z0-9_-]{6,64}$/.test(linkId)) throw new EngineError("NOT_FOUND", "this link doesn't exist");
    const owner = await this.store.getIdempotency(`link:${linkId}`);
    if (!owner) throw new EngineError("NOT_FOUND", "this link doesn't exist");
    const m = await this.merchant(owner.fingerprint);
    const link = (m.links ?? []).find((l) => l.id === linkId);
    if (!link || !link.active || m.pausedAt) throw new EngineError("NOT_FOUND", "this link is no longer active");
    if (link.expiresAt && this.ports.clock.now() >= link.expiresAt) throw new EngineError("NOT_FOUND", "this link has ended");
    return { m, link };
  }

  async links(merchantId: string): Promise<PaymentLink[]> {
    return Promise.all(((await this.merchant(merchantId)).links ?? []).map((l) => this.shownLink(l)));
  }

  async setLinkActive(merchantId: string, linkId: string, active: boolean): Promise<PaymentLink> {
    const m = await this.merchant(merchantId);
    const link = (m.links ?? []).find((l) => l.id === linkId);
    if (!link) throw new EngineError("NOT_FOUND", "no such link");
    const next = { ...link, active };
    await this.save(m, { ...m, links: (m.links ?? []).map((l) => (l.id === linkId ? next : l)) });
    return this.shownLink(next);
  }

  /**
   * Someone opened a link: the checkout to send them to. `visitor` is the address they came from, for pacing.
   * `chosenCents` is the amount a customer picked on a link that lets them choose.
   */
  async openLink(linkId: string, visitor: string, chosenCents?: number, sendTo?: Partial<Delivery>): Promise<{ checkout_url: string }> {
    const first = await this.openableLink(linkId);
    const delivery = first.link.page?.delivery ? checkDelivery(sendTo) : undefined;
    this.limit(`link-visitor:${visitor}`, LINK_LIMITS.perVisitor);
    let amount = first.link.amountCents;
    if (first.link.custom) {
      const { minCents, maxCents } = first.link.custom;
      if (chosenCents === undefined) throw new EngineError("INVALID_REQUEST", "choose an amount");
      if (!Number.isSafeInteger(chosenCents) || chosenCents < minCents || chosenCents > maxCents) throw new EngineError("INVALID_REQUEST", `choose an amount from ${dollars(minCents)} to ${dollars(maxCents)}`);
      amount = chosenCents;
    }
    return this.oneAtATime(`link:${linkId}`, async () => {
      const { m, link: cur } = await this.openableLink(linkId);
      const partNo = partDue(cur);
      const part = cur.parts?.[partNo];
      // Any of this part's checkouts, not only the last: one that ran out may have been paid since.
      const before = part ? await this.partSessions(part) : [];
      if (part && RecievrEngine.stateOf(before) === "paid") throw new EngineError("SESSION_CLOSED", cur.parts?.[partNo + 1] ? "this part is already paid" : "this invoice is already paid");
      // An invoice reopens the checkout already made for it while that one can still be paid.
      if (cur.once && cur.open) {
        const prev = await this.store.getSession(cur.open.sessionId);
        if (prev && PAID_STATES.has(prev.value.state)) throw new EngineError("SESSION_CLOSED", "this invoice is already paid");
        // Short: the same checkout asks for only what's missing, for as long as its address is watched. A new one
        // would ask for the whole price again. After that a person has to settle it.
        const short = [...before, ...(prev ? [prev.value] : [])].find((s) => s.state === "underpaid");
        if (short) {
          const topUpEnds = short.expiresAt.getTime() + (this.cfg.lateWindowSeconds - 86_400) * 1000;
          if (short.id === cur.open.sessionId && this.ports.clock.now().getTime() < topUpEnds) return { checkout_url: this.sessionReply(short, cur.open.token).checkout_url };
          throw new EngineError("SESSION_CLOSED", "this has been partly paid");
        }
        if (prev && (prev.value.state === "confirming" || (prev.value.state !== "expired" && prev.value.expiresAt > this.ports.clock.now()))) return { checkout_url: this.sessionReply(prev.value, cur.open.token).checkout_url };
      }
      // A limited link counts what's paid and what's still being paid, so it can never sell more than it has.
      let tracked = cur.tracked;
      let paid = cur.paid;
      if (cur.maxPayments) {
        const now = this.ports.clock.now();
        const keep: string[] = [];
        let done = 0;
        for (const id of cur.tracked ?? []) {
          const st = (await this.store.getSession(id))?.value;
          if (!st) continue;
          if (PAID_STATES.has(st.state)) done++;
          if (PAID_STATES.has(st.state) || (st.state !== "expired" && st.expiresAt > now) || st.state === "confirming" || st.state === "underpaid") keep.push(id);
        }
        paid = done;
        if (done >= cur.maxPayments) {
          // Keep the count the dashboard shows, then say no.
          if (cur.paid !== done) await this.save(m, { ...m, links: (m.links ?? []).map((l) => (l.id === linkId ? { ...cur, paid: done, tracked: keep } : l)) });
          throw new EngineError("SESSION_CLOSED", "this link has reached its limit");
        }
        if (keep.length >= cur.maxPayments) throw new EngineError("RATE_LIMITED", "every place is being paid for right now");
        tracked = keep;
      }
      this.limit(`link:${linkId}`, LINK_LIMITS.perLink);
      const { s, tok } = await this.startSession(m, part?.amountCents ?? amount, partReference(cur), { linkId, ...(delivery ? { delivery } : {}) });
      const next: PaymentLink = {
        ...cur,
        opened: cur.opened + 1,
        ...(cur.once ? { open: { sessionId: s.id, token: tok.token } } : {}),
        ...(cur.parts ? { parts: cur.parts.map((p, i) => (i === partNo ? { ...p, tried: [...this.stillMatters(p.tried ?? [], before), s.id] } : p)) } : {}),
        ...(cur.maxPayments ? { tracked: [...(tracked ?? []), s.id], paid } : {}),
      };
      await this.save(m, { ...m, links: (m.links ?? []).map((l) => (l.id === linkId ? next : l)) });
      return { checkout_url: this.sessionReply(s, tok.token).checkout_url };
    });
  }

  /**
   * Someone is back at a link they already used in this browser: where that payment is, so they don't pay twice without
   * meaning to. Nothing for a payment that ran out or was sent back.
   */
  async linkAgain(linkId: string, clientToken: string): Promise<{ state: "open" | "short" | "paying" | "paid"; amountCents: number; checkout_url: string } | null> {
    const id = await this.sessionIdByToken(clientToken).catch(() => null);
    const s = id ? (await this.store.getSession(id))?.value : undefined;
    if (!s || s.linkId !== linkId) return null;
    const live = s.expiresAt > this.ports.clock.now();
    const state = PAID_STATES.has(s.state) ? "paid" : s.state === "confirming" ? "paying" : s.state === "underpaid" ? "short" : s.state !== "expired" && live ? "open" : null;
    if (!state || refundedCents(s, false) >= s.amountCents) return null;
    return { state, amountCents: s.amountCents, checkout_url: this.sessionReply(s, clientToken).checkout_url };
  }

  /**
   * A sale at the till: a checkout for this amount, shown as a code on the shop's screen. Started by a signed-in
   * team member (the dashboard checks their role), so no key is ever in the shop's browser.
   */
  async tillCheckout(merchantId: string, amountCents: number, note: string | undefined, takenBy: string): Promise<{ id: string; checkout_url: string; amountCents: number; saleCents: number; expiresAt: Date }> {
    if (!Number.isSafeInteger(amountCents) || amountCents < MIN_CENTS || amountCents > MAX_CENTS) throw new EngineError("INVALID_REQUEST", `the amount is whole cents, from ${MIN_CENTS} to ${MAX_CENTS}`);
    this.limit(`till:${merchantId}`, TILL_LIMIT);
    const m = await this.merchant(merchantId);
    if (m.pausedAt) throw new EngineError("INVALID_REQUEST", "this project is paused");
    const clean = cleanLabel(note).replace(/[^A-Za-z0-9 _.:#/@+=,()-]/g, "").trim();
    const stamp = this.ports.clock.now().toISOString().slice(0, 16).replace("T", " ");
    const reference = (clean ? `Till: ${clean}` : `Till sale ${stamp}`).slice(0, 100);
    checkReference(reference);
    const { s, tok } = await this.startSession(m, amountCents, reference, { tillBy: takenBy.slice(0, 64) });
    return { id: s.id, checkout_url: this.sessionReply(s, tok.token).checkout_url, amountCents: s.amountCents, saleCents: amountCents, expiresAt: s.expiresAt };
  }

  /** Where a till sale is, for the shop's screen. Another project's checkout is "not found". */
  async tillStatus(merchantId: string, sessionId: string): Promise<{ state: "waiting" | "confirming" | "paid" | "short" | "expired" | "review"; amountCents: number; receivedCents?: number }> {
    const st = typeof sessionId === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(sessionId) ? await this.store.getSession(sessionId) : null;
    if (!st || st.value.merchantId !== merchantId || !st.value.tillBy) throw new EngineError("NOT_FOUND", "sale not found");
    const s = st.value;
    const state = PAID_STATES.has(s.state) ? (s.state === "held" ? "review" : "paid") : s.state === "confirming" ? "confirming" : s.state === "underpaid" ? "short" : s.state === "expired" ? "expired" : "waiting";
    return { state, amountCents: s.amountCents, ...(s.receivedCents ? { receivedCents: s.receivedCents } : {}) };
  }

  private symbolOf(a: SettlementAddress): string {
    const t = findVerified(a.chain, a.token);
    if (!t) throw new Error("settlement token missing from catalog");
    return t.symbol;
  }

  private async sessionIdByToken(clientToken: string): Promise<string> {
    if (typeof clientToken !== "string" || !/^cs_[A-Za-z0-9_-]{43}$/.test(clientToken)) throw new EngineError("NOT_FOUND", "checkout not found");
    const id = await this.store.sessionIdBy("client_token", hashClientToken(clientToken));
    if (!id) throw new EngineError("NOT_FOUND", "checkout not found");
    return id;
  }

  /** A merchant reads one of its own sessions. Another merchant's session is "not found", never "forbidden". */
  async getSession(apiKey: string, id: string): Promise<Session> {
    const m = await this.authenticate(apiKey, "sessions:read");
    const st = typeof id === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(id) ? await this.store.getSession(id) : null;
    if (!st || st.value.merchantId !== m.id) throw new EngineError("NOT_FOUND", "session not found");
    return st.value;
  }

  async checkout(clientToken: string): Promise<CheckoutView> {
    const id = await this.sessionIdByToken(clientToken);
    this.limit(`read:${id}`, LIMITS.checkoutRead);
    const st = await this.store.getSession(id);
    if (!st) throw new EngineError("NOT_FOUND", "checkout not found");
    return this.view(st.value);
  }

  private async view(s: Session): Promise<CheckoutView> {
    const m = (await this.store.getMerchant(s.merchantId)) as Merchant;
    // A same-coin network (Bitcoin) is listed only when this shop can take it for this amount.
    const now = this.ports.clock.now();
    const testMode = this.cfg.sandbox && !this.cfg.livemode;
    const coinReady = (c: ChainId) => {
      const p = m.coinPayouts?.[c];
      return !!p && (testMode || canForwardTo(p, now)) && s.amountCents >= SAME_COIN_MIN_CENTS && this.cfg.depositChains.includes(c) && this.cfg.nativeDepositChains.includes(c);
    };
    const offered = this.networksFor(m, now).filter((c) => !SAME_COIN_CHAINS.includes(c) || coinReady(c));
    const onlyCoin = offered.filter(paysDirect).map((c) => [c, c === m.settlement.chain ? m.settlement.token : m.networkPayouts?.[c]?.token] as const).filter((x) => x[1]);
    const view: CheckoutView = {
      id: s.id,
      merchant: { name: m.name, domain: m.domain, networks: offered, ...(onlyCoin.length ? { onlyCoin: Object.fromEntries(onlyCoin) } : {}), ...(m.settings?.color ? { color: m.settings.color } : {}), ...(m.profile?.logo ? { logo: m.profile.logo } : {}) },
      ...(this.cfg.siteUrl ? { poweredBy: `${this.cfg.siteUrl.replace(/\/+$/, "")}/?ref=${this.referralCode(m)}`, ...(m.receiptInvite !== false ? { receiptInvite: true } : {}) } : {}),
      reference: s.reference,
      amountCents: s.amountCents,
      ...(s.baseCents !== undefined ? { feeCents: s.amountCents - s.baseCents } : {}),
      settlement: { symbol: s.settlementToken.symbol, chain: s.settlementToken.chain },
      state: s.state,
      expiresAt: s.expiresAt.toISOString(),
    };
    if (s.quote) {
      view.quote = {
        mode: s.quote.mode,
        chain: s.quote.token.chain,
        token: s.quote.token.address,
        symbol: s.quote.token.symbol,
        decimals: s.quote.token.decimals,
        payAmount: s.quote.payAmount.toString(),
        expiresAt: s.quote.expiresAt.toISOString(),
        // The address is for this checkout only and stops being offered when the checkout closes.
        ...(s.quote.depositAddress ? { depositAddress: s.quote.depositAddress, uri: s.quote.uri ?? null, addressExpiresAt: s.expiresAt.toISOString() } : {}),
      };
    }
    if (s.progress && s.quote) view.progress = { ...s.progress, etaSeconds: etaSeconds(s.quote.token.chain, Math.max(0, s.progress.need - s.progress.have)) };
    if (s.payment) view.payment = s.payment;
    if (s.card?.paid) view.card = true;
    const paidAt = s.history.filter((x) => x.event === "payment_confirmed").at(-1)?.at;
    if (paidAt) view.paidAt = paidAt.toISOString();
    if (s.movedFrom) view.movedFrom = s.movedFrom;
    if (s.state === "underpaid") {
      const received = s.receivedCents ?? 0;
      view.short = { receivedCents: received, missingCents: Math.max(0, s.amountCents - received) };
    }
    if (this.cfg.payerDetailsCents > 0 && s.amountCents >= this.cfg.payerDetailsCents) view.payerDetails = s.payer ? "given" : "needed";
    if (this.ports.receipts) view.receipts = true;
    if (s.receipt) view.receipt = { to: s.receipt.masked, status: s.receipt.sentAt ? "sent" : s.receipt.failedAt ? "failed" : s.receipt.queuedAt ? "queued" : "waiting" };
    return view;
  }

  /** Customer picked a token. Checks the token, prices it and, in deposit mode, assigns a fresh address. */
  async quote(clientToken: string, pick: { chain: ChainId; token: string; mode: PaymentMode }): Promise<CheckoutView> {
    return this.quoteById(await this.sessionIdByToken(clientToken), pick);
  }

  private async quoteById(id: string, pick: { chain: ChainId; token: string; mode: PaymentMode }): Promise<CheckoutView> {
    this.limit(`quote:${id}`, LIMITS.quote);
    const st = await this.store.getSession(id);
    if (!st) throw new EngineError("NOT_FOUND", "checkout not found");
    const s = st.value;
    const now = this.ports.clock.now();
    if (s.state !== "open" && s.state !== "awaiting_payment") throw new EngineError("SESSION_CLOSED", "this checkout can no longer change token");
    if (now >= s.expiresAt) throw new EngineError("SESSION_CLOSED", "this checkout has expired");
    if (s.deposits.length > 0 || s.routerEvents.length > 0) throw new EngineError("SESSION_CLOSED", "a payment has already been seen for this checkout");
    if (await this.holds(s, now)) throw new EngineError("SESSION_CLOSED", "You already have a payment open for this. Finish it first, so you don't pay twice.");
    delete s.local;
    if (this.cfg.payerDetailsCents > 0 && s.amountCents >= this.cfg.payerDetailsCents && !s.payer) throw new EngineError("QUOTE_REFUSED", "For a payment this size, add your name and country first.");

    const c = CHAINS[pick.chain];
    if (!c) throw new EngineError("INVALID_REQUEST", "unknown network");
    if (pick.mode === "wallet" && (!c.walletMode || !this.cfg.routers[pick.chain])) throw new EngineError("QUOTE_REFUSED", "Paying from a connected wallet isn't available on this network. Send to an address instead.");
    if (!isCheckoutChain(pick.chain)) throw new EngineError("QUOTE_REFUSED", "This network isn't available for payments. Pick another one.");
    // Never an address nothing watches: a payment there would arrive and never be credited.
    if (pick.mode === "deposit" && !this.cfg.depositChains.includes(pick.chain)) throw new EngineError("QUOTE_REFUSED", "This network isn't available right now. Try another one.");
    if (pick.mode === "deposit" && pick.token === NATIVE && !this.cfg.nativeDepositChains.includes(pick.chain)) throw new EngineError("QUOTE_REFUSED", "This coin can't be sent to an address on this network yet. Pick a dollar coin such as USDC or USDT instead.");
    const m = (await this.store.getMerchant(s.merchantId)) as Merchant;
    if (!this.networksFor(m, now).includes(pick.chain)) throw new EngineError("QUOTE_REFUSED", "This shop doesn't take payments on this network. Pick another one.");
    // Paid out on the network it's paid on: the terms follow the customer's pick, and go back if they change it.
    this.aim(s, m, pick.chain, now);
    const payout = s.away?.payout ?? m.settlement;
    if (SAME_COIN_CHAINS.includes(pick.chain)) return this.quoteSameCoin(s, st.version, m, pick, now);
    // A wallet payment goes straight to the payout address in the customer's own transaction, so it waits out
    // a just-changed address exactly like a forwarder does. Paying to an address still works: that money is held.
    if (pick.mode === "wallet" && !canForwardTo(payout, now)) throw new EngineError("QUOTE_REFUSED", "Paying from a connected wallet isn't available for this checkout right now. Send to an address instead.");
    // A forwarder only passes tokens on: a native coin sent to one could never be moved.
    const direct = paysDirect(pick.chain);
    if (direct) await this.checkDirect(s, pick, payout, now);
    const tunnel = pick.mode !== "deposit" || pick.token === NATIVE ? null : direct ? { ref: s.ref, merchant: s.payTo ?? payout.address, token: s.settlementToken.address } : this.tunnelIntent(s, m, pick.chain, now);
    if (pick.mode === "deposit" && !tunnel && !this.walletFor(pick.chain, s.vault)) throw new EngineError("QUOTE_REFUSED", "This network isn't available right now. Try another one.");

    const facts = await this.ports.tokens.facts(pick.chain, pick.token);
    if (!facts) throw new EngineError("QUOTE_REFUSED", "We couldn't find that token on this network.");
    const verdict = assessToken(facts, pick.mode, s.amountCents);
    if (!verdict.ok) throw new EngineError("QUOTE_REFUSED", rejectionMessage(verdict.reasons[0] as Parameters<typeof rejectionMessage>[0]));

    const payToken = facts.token;
    const requiredOut = requiredSettlement(s.amountCents, s.settlementToken);
    // Deposit mode values dollar stablecoins at par, so they are quoted at par.
    const atPar = pick.mode === "deposit" && payToken.class === "usd-stable";
    let route;
    if (!isSameToken(payToken, s.settlementToken)) {
      if (atPar) {
        const scale = 10n ** BigInt(payToken.decimals);
        const out = 10n ** BigInt(s.settlementToken.decimals);
        route = { amountIn: scale, expectedOut: out, priceImpactBps: 0, crossChain: payToken.chain !== s.settlementToken.chain, validUntil: new Date(now.getTime() + 3_600_000) };
      } else {
        const probe = await this.ports.routes.route(payToken, s.settlementToken, 10n ** BigInt(payToken.decimals));
        if (!probe) throw new EngineError("QUOTE_REFUSED", "We couldn't get a price for that token right now. Try another one.");
        route = probe;
      }
    }
    const r = buildQuote({
      payToken,
      settlementToken: s.settlementToken,
      requiredOut,
      route,
      slippageBps: atPar ? 0 : this.cfg.slippageBps,
      maxPriceImpactBps: this.cfg.maxPriceImpactBps,
      ttlSeconds: pick.mode === "wallet" ? this.cfg.walletQuoteSeconds : this.cfg.depositQuoteSeconds,
      now,
    });
    if (!r.ok) throw new EngineError("QUOTE_REFUSED", "We couldn't get a price for that token right now. Try another one.");

    const minOut = atPar && !isSameToken(payToken, s.settlementToken) ? (r.quote.minOut * BigInt(10_000 - this.cfg.stableSwapToleranceBps)) / 10_000n : r.quote.minOut;
    const q: SessionQuote = { mode: pick.mode, token: payToken, payAmount: r.quote.payAmount, minOut, expiresAt: r.quote.expiresAt };
    if (pick.mode === "deposit") {
      // Reuse the address if this session already has one on this chain of the same kind. A forwarder can only
      // pass tokens on, so switching to the native coin (or back) must never reuse the other kind's address.
      const sameKind = tunnel ? s.tunnel?.chain === pick.chain : !s.tunnel;
      const existing = s.quote?.mode === "deposit" && s.quote.token.chain === pick.chain && sameKind ? s.quote.depositAddress : undefined;
      // Through the tunnel the address is the checkout's own forwarder, worked out from the contract.
      let address = existing;
      if (!address) {
        if (tunnel && direct) {
          // Made and proven by the signer. Everything it will pay is fixed now: this business address, this coin.
          const fresh = await this.ports.deposits.allocate(pick.chain, s.id);
          address = fresh.address;
          s.depositIndex = fresh.derivationIndex;
          s.tunnel = { chain: pick.chain, intent: tunnel, transfers: [] };
        } else if (tunnel) {
          address = this.ports.tunnel?.address(pick.chain, tunnel) as string;
          s.tunnel = { chain: pick.chain, intent: tunnel, transfers: [] };
          delete s.depositIndex;
        } else {
          const fresh = await this.ports.deposits.allocate(pick.chain, s.id);
          address = fresh.address;
          s.depositIndex = fresh.derivationIndex;
          delete s.tunnel;
        }
      }
      // One address, one checkout, ever. The database refuses a second owner too; this says why.
      const owner = await this.store.sessionIdBy("deposit", `${pick.chain}:${normalizeKey(pick.chain, address)}`);
      if (owner && owner !== s.id) throw new EngineError("BUSY", "couldn't assign a fresh address; try again");
      q.depositAddress = address;
      q.uri = paymentUri({ token: payToken, to: address, amount: q.payAmount, label: m.name });
      s.depositKey = `${pick.chain}:${normalizeKey(pick.chain, address)}`;
    }
    s.quote = q;
    this.apply(s, "quote_issued");
    try {
      await this.store.saveSession(s, st.version, []);
    } catch (err) {
      if (err instanceof ConflictError) throw new EngineError("BUSY", "this checkout just changed; try again");
      throw err;
    }
    return this.view(s);
  }

  /**
   * Bitcoin and other same-coin networks: the customer sends the coin to a fresh address, and the business is
   * paid in that coin at the address it gave for the network. Offered only when the server watches the network,
   * the business's address is past its 24-hour hold, and two price sources agree.
   */
  private async quoteSameCoin(s: Session, version: number, m: Merchant, pick: { chain: ChainId; token: string; mode: PaymentMode }, now: Date): Promise<CheckoutView> {
    const name = CHAINS[pick.chain].name;
    if (pick.mode !== "deposit" || pick.token !== NATIVE) throw new EngineError("QUOTE_REFUSED", `On ${name}, send ${CHAINS[pick.chain].nativeSymbol} to the address shown.`);
    if (!this.cfg.depositChains.includes(pick.chain) || !this.cfg.nativeDepositChains.includes(pick.chain)) throw new EngineError("QUOTE_REFUSED", "This network isn't available right now. Try another one.");
    const payout = m.coinPayouts?.[pick.chain];
    const testMode = this.cfg.sandbox && !this.cfg.livemode;
    if (!payout || (!testMode && !canForwardTo(payout, now))) throw new EngineError("QUOTE_REFUSED", `This shop can't take ${name} right now. Pick another network.`);
    if (s.amountCents < SAME_COIN_MIN_CENTS) throw new EngineError("QUOTE_REFUSED", `${name} is for payments of $${SAME_COIN_MIN_CENTS / 100} or more. Pick another network for this one.`);
    const token = findVerified(pick.chain, NATIVE);
    const micro = this.ports.coinPrice ? await this.ports.coinPrice(CHAINS[pick.chain].nativeSymbol).catch(() => null) : null;
    if (!token || !micro || micro <= 0n) throw new EngineError("QUOTE_REFUSED", "We couldn't get a price for that coin right now. Try another one.");
    // Whole units of the coin's smallest part, rounded up so the business is never short.
    const scale = 10n ** BigInt(token.decimals);
    const num = BigInt(s.amountCents) * 10_000n * scale;
    const payAmount = (num + micro - 1n) / micro;
    const q: SessionQuote = { mode: "deposit", token, payAmount, minOut: payAmount, expiresAt: new Date(now.getTime() + this.cfg.depositQuoteSeconds * 1000) };
    let address = s.quote?.mode === "deposit" && s.quote.token.chain === pick.chain ? s.quote.depositAddress : undefined;
    if (!address) {
      const fresh = await this.ports.deposits.allocate(pick.chain, s.id);
      address = fresh.address;
      s.depositIndex = fresh.derivationIndex;
    }
    delete s.tunnel;
    const owner = await this.store.sessionIdBy("deposit", `${pick.chain}:${normalizeKey(pick.chain, address)}`);
    if (owner && owner !== s.id) throw new EngineError("BUSY", "couldn't assign a fresh address; try again");
    q.depositAddress = address;
    q.uri = paymentUri({ token, to: address, amount: payAmount, label: m.name });
    s.depositKey = `${pick.chain}:${normalizeKey(pick.chain, address)}`;
    // The payout address is fixed now: a change made after this checkout started never redirects its money.
    s.sameCoin = { chain: pick.chain, to: payout.address };
    s.quote = q;
    this.apply(s, "quote_issued");
    try {
      await this.store.saveSession(s, version, []);
    } catch (err) {
      if (err instanceof ConflictError) throw new EngineError("BUSY", "this checkout just changed; try again");
      throw err;
    }
    return this.view(s);
  }

  /**
   * Sets where a same-coin network's payments go. Checked like the main payout address: a valid address for the
   * network, not a look-alike of one the business already uses, held for 24 hours, and announced by webhook.
   */
  async setCoinPayout(merchantId: string, chain: ChainId, address: string): Promise<SettlementAddress> {
    if (!SAME_COIN_CHAINS.includes(chain)) throw new EngineError("INVALID_REQUEST", "this network is paid out in your main payout coin");
    const m = await this.merchant(merchantId);
    const current = m.coinPayouts?.[chain] ?? null;
    const next = typeof address === "string" ? address.trim() : "";
    const known = [m.settlement.address, ...Object.values(m.coinPayouts ?? {}).map((x) => (x as SettlementAddress).address)];
    const issues = reviewSettlementChange(current, chain, next, known);
    if (issues.includes("invalid")) throw new EngineError("INVALID_REQUEST", `that isn't a ${CHAINS[chain].name} address`);
    if (issues.includes("same_as_current")) throw new EngineError("INVALID_REQUEST", "that's already your address");
    if (issues.includes("lookalike_of_known")) throw new EngineError("INVALID_REQUEST", "that address looks like one you already use but isn't the same. Copy it again from your wallet");
    const now = this.ports.clock.now();
    const set: SettlementAddress = { chain, token: NATIVE, address: normalizeAddress(chain, next), confirmedAt: now };
    await this.save(m, { ...m, coinPayouts: { ...(m.coinPayouts ?? {}), [chain]: set } });
    await this.notify(m, "project.payout_address_changed", { chain, ...(current ? { previous_address: current.address } : {}), new_address: set.address, usable_from: settlementUnlocksAt(set).toISOString() });
    return set;
  }

  /**
   * Sets where payments on other EVM networks are paid out: one address, on each of these networks. An address in
   * the business's own wallet works on all of them; one from an exchange works only where the exchange takes the
   * coin, which is why the business picks the networks. Each gets the main address's checks and 24-hour hold.
   */
  async setNetworkPayouts(merchantId: string, chains: readonly ChainId[], address: string): Promise<Merchant> {
    const m = await this.merchant(merchantId);
    const list = [...new Set(chains)];
    if (!list.length) throw new EngineError("INVALID_REQUEST", "pick at least one network");
    const next = typeof address === "string" ? address.trim() : "";
    const now = this.ports.clock.now();
    const known = [m.settlement.address, ...Object.values(m.networkPayouts ?? {}).map((x) => (x as SettlementAddress).address)].filter((a) => /^0x/i.test(a) === /^0x/i.test(next));
    const payouts = { ...(m.networkPayouts ?? {}) };
    const changed: { set: SettlementAddress; previous?: string }[] = [];
    for (const chain of list) {
      const asset = this.payoutNetworks().includes(chain) ? payoutAssetOn(chain, this.symbolOf(m.settlement)) : null;
      if (!asset) throw new EngineError("INVALID_REQUEST", "payouts aren't available on this network");
      if (chain === m.settlement.chain) throw new EngineError("INVALID_REQUEST", `${CHAINS[chain].name} is your main payout network; change its address in the main payout settings`);
      const current = payouts[chain] ?? null;
      const issues = reviewSettlementChange(current, chain, next, known);
      if (issues.includes("invalid")) throw new EngineError("INVALID_REQUEST", `that isn't a ${CHAINS[chain].name} address`);
      if (issues.includes("lookalike_of_known")) throw new EngineError("INVALID_REQUEST", "that address looks like one you already use but isn't the same. Copy it again from your wallet");
      // Already set to this address: left alone, so saving again never restarts its wait.
      if (issues.includes("same_as_current")) continue;
      if (paysDirect(chain)) await this.mustBeWallet(chain, next);
      const set: SettlementAddress = { chain, token: asset.address, address: normalizeAddress(chain, next), confirmedAt: this.confirmedAt(now), ...(paysDirect(chain) ? { walletSeen: true } : {}) };
      payouts[chain] = set;
      changed.push({ set, ...(current ? { previous: current.address } : {}) });
    }
    if (!changed.length) throw new EngineError("INVALID_REQUEST", "that's already your address there");
    const saved: Merchant = { ...m, networkPayouts: payouts };
    await this.save(m, saved);
    for (const { set, previous } of changed) {
      await this.notify(saved, "project.payout_address_changed", { chain: set.chain, ...(previous ? { previous_address: previous } : {}), new_address: set.address, usable_from: settlementUnlocksAt(set).toISOString() });
    }
    return saved;
  }

  /** Stops offering a network. Payments already under way there are still paid out to the address they were given. */
  async removeNetworkPayout(merchantId: string, chain: ChainId): Promise<Merchant> {
    const m = await this.merchant(merchantId);
    if (!m.networkPayouts?.[chain]) throw new EngineError("NOT_FOUND", "there's no payout address on this network");
    const { [chain]: _gone, ...rest } = m.networkPayouts;
    const saved: Merchant = { ...m, networkPayouts: rest };
    await this.save(m, saved);
    return saved;
  }

  private async seenOnNetwork(chain: ChainId, address: string): Promise<{ walletSeen?: true }> {
    if (!paysDirect(chain) || !this.payoutNetworks().includes(chain)) return {};
    await this.mustBeWallet(chain, address);
    return { walletSeen: true };
  }
  /** A Solana address has no built-in typo check, so it must be a wallet both providers can see. */
  private async mustBeWallet(chain: ChainId, address: string): Promise<void> {
    if (address === this.cfg.hotWallets[chain]) throw new EngineError("INVALID_REQUEST", "That address belongs to Recievr, not to you.");
    if (!(await this.payableWallet(chain, address)))
      throw new EngineError("INVALID_REQUEST", `We can't find a wallet at that ${CHAINS[chain].name} address. Copy it again from your wallet. If the wallet is new, send it a little ${CHAINS[chain].nativeSymbol} first.`);
  }

  /** The business's payout address on another network, once it can be used. */
  private awayPayout(m: Merchant, chain: ChainId, now: Date): SettlementAddress | null {
    const p = m.networkPayouts?.[chain];
    if (!p) return null;
    return (this.cfg.sandbox && !this.cfg.livemode) || canForwardTo(p, now) ? p : null;
  }

  /**
   * The networks a customer may pay this business on. Money is paid out on the network it arrives on, so an EVM
   * network counts only when it is the main payout network or has a payout address of its own. Same-coin networks
   * have their own rule (quoteSameCoin). If the business's own choice leaves none, its main network stays.
   */
  private networksFor(m: Merchant, now: Date): ChainId[] {
    const chosen = m.settings?.networks ?? CHECKOUT_CHAINS;
    if (this.cfg.crossNetworkPayouts) return [...chosen];
    const payable = chosen.filter((c) => c === m.settlement.chain || SAME_COIN_CHAINS.includes(c) || this.awayPayout(m, c, now) !== null);
    return payable.length ? payable : [m.settlement.chain];
  }

  /** Points a checkout's payout at `chain`, or back at the business's main one. */
  private aim(s: Session, m: Merchant, chain: ChainId, now: Date): void {
    const home = s.away?.home ?? { token: s.settlementToken, ...(s.payTo !== undefined ? { payTo: s.payTo } : {}) };
    const payout = chain === home.token.chain ? null : this.awayPayout(m, chain, now);
    if (payout) {
      s.away = { payout, home };
      s.settlementToken = findVerified(chain, payout.token) as Token;
      s.payTo = payout.address;
    } else if (s.away) {
      s.settlementToken = home.token;
      if (home.payTo !== undefined) s.payTo = home.payTo;
      else delete s.payTo;
      delete s.away;
    }
  }

  /** Paid on a same-coin network: one transaction from the deposit address pays the business and Recievr's fee. */
  private async startSweep(s: Session, q: SessionQuote): Promise<void> {
    const conv = s.conversion as NonNullable<Session["conversion"]>;
    const sc = s.sameCoin as NonNullable<Session["sameCoin"]>;
    if (conv.hashes.length > 0) return;
    if (!this.ports.signer.sweep) return void noteOnce(s, "payout waiting: this signer can't send on this network");
    const feeTo = this.cfg.hotWallets[sc.chain];
    if (!feeTo) return void noteOnce(s, `payout waiting: no company address on ${sc.chain}`);
    if (!q.depositAddress || s.depositIndex === undefined) return void noteOnce(s, "payout waiting: no deposit address");
    if (!sc.plan) {
      // Every confirmed output on the address, as the watcher and the second data service report it, fixed now.
      // Anything arriving later stays on the address for a person to look at; it is never added to a request the
      // signer may already have signed.
      const outs = s.deposits.filter((d) => d.canonical && d.succeeded && d.depth > 0 && d.token === NATIVE).map((d) => ({ txid: d.txHash, vout: d.logIndex, amount: d.amount }));
      const sum = outs.reduce((t, i) => t + i.amount, 0n);
      if (sum <= 0n) return;
      const minFee = (BigInt(this.cfg.feeMinCents) * q.payAmount + BigInt(s.amountCents) - 1n) / BigInt(s.amountCents);
      const pct = (sum * BigInt(this.cfg.feeBps)) / 10_000n;
      const fee = pct > minFee ? pct : minFee;
      const maxNet = (sum * BigInt(SAME_COIN_MAX_NETWORK_FEE_BPS)) / 10_000n;
      if (fee + maxNet >= sum) return void noteOnce(s, "payout waiting: the payment is too small to pay out");
      sc.plan = { inputs: outs, feeAmount: fee, maxNetworkFee: maxNet };
    }
    const { feeAmount, maxNetworkFee } = sc.plan;
    const inputs = sc.plan.inputs.map((i) => ({ ...i, address: q.depositAddress as string, index: s.depositIndex as number }));
    const total = inputs.reduce((t, i) => t + i.amount, 0n);
    // An output in the plan that the network took back (a reorg) stops the payout for a person.
    const live = new Set(s.deposits.filter((d) => d.canonical && d.succeeded && d.depth > 0).map((d) => `${d.txHash}:${d.logIndex}`));
    if (inputs.some((i) => !live.has(`${i.txid}:${i.vout}`))) return void noteOnce(s, "payout waiting: a payment it would spend is no longer confirmed");
    try {
      const r = await this.ports.signer.sweep({ idempotencyKey: `sweep:${s.id}`, chain: sc.chain, inputs, to: sc.to, feeTo, feeAmount, maxNetworkFee });
      if (r.networkFee > maxNetworkFee || r.merchantAmount + r.networkFee + feeAmount !== total) throw new Error("the signer's payout doesn't add up");
      sc.sweep = { txHash: r.txHash, merchantAmount: r.merchantAmount, networkFee: r.networkFee, feeAmount };
      conv.hashes.push(r.txHash);
      this.apply(s, "conversion_started");
    } catch (err) {
      this.signerFailure(s, conv, err);
    }
  }

  /** The payout counts once both data services show it at the network's confirmations. */
  private async finishSweep(s: Session): Promise<void> {
    const sc = s.sameCoin as NonNullable<Session["sameCoin"]>;
    if (!sc.sweep || !this.ports.txDepth) return;
    const d = await this.ports.txDepth(sc.chain, sc.sweep.txHash).catch(() => null);
    if (!d || d.depth < confirmationsFor(sc.chain, s.amountCents)) return;
    const conv = s.conversion as NonNullable<Session["conversion"]>;
    conv.realizedOut = sc.sweep.merchantAmount;
    if (this.apply(s, "conversion_done") && this.apply(s, "forward_confirmed")) {
      this.emit(s, "payout.settled", { chain: sc.chain, to: sc.to, amount: sc.sweep.merchantAmount.toString(), fee: sc.sweep.feeAmount.toString(), network_fee: sc.sweep.networkFee.toString(), tx_hash: sc.sweep.txHash });
    }
  }

  /**
   * What the customer's wallet must send for the current wallet quote: the
   * router payment, fixed by the server. The router pays the merchant and
   * Recievr's fee in the customer's own transaction.
   */
  async walletPayment(clientToken: string): Promise<{ chain: ChainId; router: string; ref: string; merchant: string; token: string; amount: bigint; deadline: number; tokenIn: Token; amountIn: bigint }> {
    const id = await this.sessionIdByToken(clientToken);
    const s = (await this.store.getSession(id))?.value;
    if (!s) throw new EngineError("NOT_FOUND", "checkout not found");
    const q = s.quote;
    if (!q || q.mode !== "wallet") throw new EngineError("INVALID_REQUEST", "pick a token to pay from your wallet first");
    if (s.state !== "awaiting_payment") throw new EngineError("SESSION_CLOSED", "this checkout can't take a payment now");
    const now = this.ports.clock.now();
    if (now >= q.expiresAt) throw new EngineError("QUOTE_REFUSED", "This price has expired. Pick the token again.");
    const router = this.cfg.routers[q.token.chain];
    if (!router) throw new EngineError("QUOTE_REFUSED", "Paying from a connected wallet isn't available on this network.");
    const m = (await this.store.getMerchant(s.merchantId)) as Merchant;
    return {
      chain: q.token.chain,
      router,
      ref: s.ref,
      merchant: s.payTo ?? m.settlement.address,
      token: s.settlementToken.address,
      amount: q.minOut,
      deadline: Math.floor(q.expiresAt.getTime() / 1000),
      tokenIn: q.token,
      amountIn: q.payAmount,
    };
  }

  /* ---------- paying with local money ---------- */

  private async localHolds(s: Session, now: Date): Promise<boolean> {
    if (!s.local) return false;
    return now < s.local.until || (this.ports.localHeld ? await this.ports.localHeld(s.id) : true);
  }

  /** Another way of paying is under way, so nothing else may be paid and the checkout can't run out. */
  private async holds(s: Session, now: Date): Promise<boolean> {
    return (await this.localHolds(s, now)) || (!!s.card && (now < s.card.until || !!(await this.ports.cardHeld?.(s.id)))) || (!!s.hold && !s.hold.facts && (now < s.hold.until || !!(await this.ports.holdHeld?.(s.id))));
  }

  /* ---------- paying by card ---------- */

  /** Keeps this checkout for a card payment, so it can't be paid another way as well. Asked again, the same answer. */
  async beginCard(clientToken: string): Promise<{ sessionId: string; merchantId: string; amountCents: number; label: string }> {
    const id = await this.sessionIdByToken(clientToken);
    this.limit(`quote:${id}`, LIMITS.quote);
    const now = this.ports.clock.now();
    const s = await this.mutate(id, async (s) => {
      if (!this.ports.cardHeld) throw new EngineError("NOT_FOUND", "not found");
      const mine = !!s.card && (await this.ports.cardHeld(id));
      if (s.state !== "open" && s.state !== "awaiting_payment") throw new EngineError("SESSION_CLOSED", "this checkout can no longer be paid this way");
      if (mine) return false;
      if (now >= s.expiresAt) throw new EngineError("SESSION_CLOSED", "this checkout has expired");
      if (s.deposits.length > 0 || s.routerEvents.length > 0) throw new EngineError("SESSION_CLOSED", "a payment has already been seen for this checkout");
      if (await this.holds(s, now)) throw new EngineError("SESSION_CLOSED", "You already have a payment open for this. Finish it first, so you don't pay twice.");
      if (this.cfg.payerDetailsCents > 0 && s.amountCents >= this.cfg.payerDetailsCents && !s.payer) throw new EngineError("QUOTE_REFUSED", "For a payment this size, add your name and country first.");
      s.card = { until: new Date(now.getTime() + 60_000) };
    });
    if (!s) throw new EngineError("NOT_FOUND", "checkout not found");
    const m = (await this.store.getMerchant(s.merchantId)) as Merchant;
    // Recievr takes nothing from a card payment, so its fee isn't added to one.
    return { sessionId: s.id, merchantId: s.merchantId, amountCents: s.baseCents ?? s.amountCents, label: `${m.name}: ${s.reference}`.slice(0, 120) };
  }

  /** The page exists, or never will: from here only a real card payment keeps the checkout. */
  async cardBegun(sessionId: string): Promise<void> {
    await this.mutate(sessionId, (s) => (s.card && !s.card.paid ? void (s.card.until = this.ports.clock.now()) : false));
  }

  /** The provider's own answer: paid, and later any refund or dispute. Telling it twice changes nothing. */
  async cardPaid(sessionId: string, paid: CardPaid): Promise<void> {
    await this.mutate(sessionId, (s) => {
      const was = s.card?.paid;
      if (was?.id === paid.id) {
        if (was.refundedCents === paid.refundedCents && was.disputed === paid.disputed) return false;
        (s.card as { paid?: CardPaid }).paid = { ...paid, paidAt: was.paidAt };
        if (paid.disputed && !was.disputed) this.emit(s, "checkout.session.disputed", { mode: "card", card_payment: paid.id });
        if (paid.refundedCents > was.refundedCents) this.emit(s, "checkout.session.refunded", { mode: "card", card_payment: paid.id, refunded_cents: paid.refundedCents });
        return;
      }
      if (s.state === "open") this.apply(s, "quote_issued");
      if (was || s.deposits.length || s.routerEvents.length || !canTransition(s.state, "payment_confirmed")) {
        // Paid another way too. The business gives the card payment back in its own account.
        if (s.duplicates.includes(paid.id)) return false;
        s.duplicates.push(paid.id);
        noteOnce(s, `also paid by card (${paid.id}): refund it in the card account`);
        this.emit(s, "checkout.session.refund_due", { card_payment: paid.id, reason: "duplicate_payment" });
        return;
      }
      s.card = { until: paid.paidAt, paid };
      // The fee a customer pays on coins was never part of this sale.
      s.amountCents = paid.amountCents;
      delete s.baseCents;
      // A coin picked earlier wasn't what paid.
      delete s.quote;
      delete s.progress;
      this.apply(s, "payment_confirmed");
      if (this.apply(s, "settled_direct")) this.emit(s, "checkout.session.completed", { mode: "card", card_payment: paid.id });
    });
  }

  /* ---------- protected payments ---------- */

  /** What a protected payment of this checkout would be, or null where it can't be one. Changes nothing. */
  async holdOffer(clientToken: string): Promise<{ sessionId: string; sendDays: number; checkDays: number; chain: ChainId; token: string } | null> {
    const s = (await this.store.getSession(await this.sessionIdByToken(clientToken)))?.value;
    const at = this.cfg.hold;
    const m = s && at ? await this.store.getMerchant(s.merchantId) : null;
    const p = m?.settings?.protect;
    if (!s || !at || !m || !p || (s.state !== "open" && s.state !== "awaiting_payment") || !this.networksFor(m, this.ports.clock.now()).includes(at.chain)) return null;
    return { sessionId: s.id, ...p, chain: at.chain, token: at.token };
  }

  /** Keeps this checkout for a protected payment while the buyer's wallet is asked. The same wallet may ask again. */
  async beginHold(clientToken: string): Promise<{ sessionId: string; merchantId: string; shop: string; reference: string; ref: string; merchant: string; units: bigint; amountCents: number; sendDays: number; checkDays: number }> {
    const offer = await this.holdOffer(clientToken);
    if (!offer) throw new EngineError("QUOTE_REFUSED", "This shop can't take protected payments right now. Pay another way.");
    const { s, version, merchant, units } = await this.localReady(offer.sessionId, this.cfg.hold, (s) => !!s.hold);
    const now = this.ports.clock.now();
    s.hold = { until: new Date(now.getTime() + 60_000) };
    try {
      await this.store.saveSession(s, version, []);
    } catch (err) {
      if (err instanceof ConflictError) throw new EngineError("BUSY", "this checkout just changed; try again");
      throw err;
    }
    const m = (await this.store.getMerchant(s.merchantId)) as Merchant;
    return { sessionId: s.id, merchantId: m.id, shop: m.name, reference: s.reference, ref: s.ref, merchant, units, amountCents: s.amountCents, sendDays: offer.sendDays, checkDays: offer.checkDays };
  }

  /** Where the money is now. Saying the same thing twice changes nothing. */
  async holdSeen(sessionId: string, facts: HoldFacts): Promise<void> {
    await this.mutate(sessionId, (s) => {
      const was = s.hold?.facts?.stage;
      if (was === facts.stage) return false;
      const mode = "protected";
      if (!was) {
        if (s.state === "open") this.apply(s, "quote_issued");
        if (s.card?.paid || s.deposits.length || s.routerEvents.length || !canTransition(s.state, "payment_confirmed")) {
          const mark = `protected_${s.ref.slice(2, 14)}`;
          if (s.duplicates.includes(mark)) return false;
          s.duplicates.push(mark);
          noteOnce(s, "also paid as a protected payment: don't send it twice, and the money goes back by itself");
          this.emit(s, "checkout.session.refund_due", { mode, reason: "duplicate_payment" });
          return;
        }
        delete s.quote;
        delete s.progress;
        this.apply(s, "payment_confirmed");
        this.emit(s, "checkout.session.protected", { mode, send_by: facts.sendBy.toISOString() });
      }
      s.hold = { until: s.hold?.until ?? this.ports.clock.now(), facts };
      if (facts.stage === "disputed") this.emit(s, "checkout.session.disputed", { mode });
      if (facts.stage === "returned" && this.apply(s, "refund_confirmed")) this.emit(s, "checkout.session.refunded", { mode, refunded_cents: facts.returnedCents, tx_hash: facts.txHash });
      if (facts.stage === "paid") {
        if (facts.txHash) s.payment = { txHash: facts.txHash, chain: (this.cfg.hold as { chain: ChainId }).chain };
        if (this.apply(s, "settled_direct")) this.emit(s, "checkout.session.completed", { mode, tx_hash: facts.txHash, ...(facts.returnedCents ? { refunded_cents: facts.returnedCents } : {}) });
      }
    });
  }

  /** What a payment partner must lock for this checkout. Looking changes nothing. */
  async localTerms(clientToken: string): Promise<{ sessionId: string; merchant: string; units: bigint }> {
    const { s, merchant, units } = await this.localReady(await this.sessionIdByToken(clientToken));
    return { sessionId: s.id, merchant, units };
  }

  /** `mine`: this same way of paying may begin again over itself. */
  private async localReady(id: string, local = this.cfg.local, mine: (s: Session) => boolean = () => false): Promise<{ s: Session; version: number; merchant: string; units: bigint; address: string }> {
    this.limit(`quote:${id}`, LIMITS.quote);
    const st = await this.store.getSession(id);
    if (!local || !st) throw new EngineError("NOT_FOUND", "not found");
    const s = st.value;
    const now = this.ports.clock.now();
    if ((s.state !== "open" && s.state !== "awaiting_payment") || now >= s.expiresAt) throw new EngineError("SESSION_CLOSED", "this checkout can no longer be paid this way");
    if (s.deposits.length > 0 || s.routerEvents.length > 0) throw new EngineError("SESSION_CLOSED", "a payment has already been seen for this checkout");
    if (!mine(s) && (await this.holds(s, now))) throw new EngineError("SESSION_CLOSED", "You already have a payment open for this. Finish it first, so you don't pay twice.");
    if (this.cfg.payerDetailsCents > 0 && s.amountCents >= this.cfg.payerDetailsCents && !s.payer) throw new EngineError("QUOTE_REFUSED", "For a payment this size, add your name and country first.");
    const m = (await this.store.getMerchant(s.merchantId)) as Merchant;
    const refused = new EngineError("QUOTE_REFUSED", local === this.cfg.hold ? "This shop can't take protected payments right now. Pay another way." : "This shop can't take local money right now. Pay another way.");
    if (!this.networksFor(m, now).includes(local.chain)) throw refused;
    this.aim(s, m, local.chain, now);
    const payout = s.away?.payout ?? m.settlement;
    if (!canForwardTo(payout, now) || s.settlementToken.chain !== local.chain || !sameAddress(local.chain, s.settlementToken.address, local.token)) throw refused;
    const facts = await this.ports.tokens.facts(local.chain, local.token);
    if (!facts || !assessToken(facts, "wallet", s.amountCents).ok) throw refused;
    return { s, version: st.version, merchant: s.payTo ?? payout.address, units: requiredSettlement(s.amountCents, s.settlementToken), address: local.address };
  }

  /** One checkout for the owner dashboard: which shop and order it is. */
  async sessionForOwner(id: string): Promise<{ merchantId: string; reference: string } | null> {
    const s = (await this.store.getSession(id))?.value;
    return s ? { merchantId: s.merchantId, reference: s.reference } : null;
  }

  /** Keeps this checkout for a local payment while a partner is found, so it can't be paid in crypto as well. */
  async beginLocal(clientToken: string): Promise<{ sessionId: string; ref: string; merchant: string; units: bigint }> {
    const { s, version, merchant, units, address } = await this.localReady(await this.sessionIdByToken(clientToken));
    const now = this.ports.clock.now();
    s.local = { contract: address, merchant, until: new Date(now.getTime() + 180_000) };
    s.quote = { mode: "local", token: s.settlementToken, payAmount: units, minOut: units, expiresAt: s.expiresAt };
    this.apply(s, "quote_issued");
    try {
      await this.store.saveSession(s, version, []);
    } catch (err) {
      if (err instanceof ConflictError) throw new EngineError("BUSY", "this checkout just changed; try again");
      throw err;
    }
    return { sessionId: s.id, ref: s.ref, merchant, units };
  }

  /** The search is over: from here only a real order keeps the checkout. */
  async localSearched(sessionId: string): Promise<void> {
    await this.mutate(sessionId, (s) => (s.local ? void (s.local.until = this.ports.clock.now()) : false));
  }

  /* ---------- the customer's voice ---------- */

  /**
   * A customer reports a problem from the checkout. Only a transaction ID ever
   * reaches the chain lookup; only transfers into this checkout's own address
   * are kept, and they go through the same path as the watcher's. See reports.ts.
   */
  async reportIssue(
    clientToken: string,
    input: { category: ReportCategory; txHash?: string; chain?: ChainId; message?: string; contact?: string; askPerson?: boolean },
  ): Promise<{ id: string; outcome: ReportOutcome; escalated: boolean; title: string; body: string }> {
    const id = await this.sessionIdByToken(clientToken);
    const st = await this.store.getSession(id);
    if (!st) throw new EngineError("NOT_FOUND", "checkout not found");
    const s0 = st.value;
    const prior = s0.reports ?? [];
    if (prior.length >= REPORT_LIMITS.total) throw new EngineError("RATE_LIMITED", "You've sent several reports already. Our team has them and will be in touch.");
    const chain = input.chain ?? s0.quote?.token.chain;
    if (input.chain && !CHAINS[input.chain]) throw new EngineError("INVALID_REQUEST", "unknown network");
    const hash = input.txHash?.trim();
    if (hash && (!chain || !isTxId(chain, hash))) throw new EngineError("INVALID_REQUEST", "That doesn't look like a transaction ID for this network.");
    const contact = input.contact?.trim();
    if (contact && !isEmail(contact)) throw new EngineError("INVALID_REQUEST", "That email address doesn't look right.");
    const message = input.message ? cleanText(input.message, 600) : "";
    // Checked input only: a refused one costs nothing and looks up nothing.
    this.limit(`report:${id}`, REPORT_LIMITS);

    let outcome: ReportOutcome;
    let otherChain: ChainId | undefined;
    const now = this.ports.clock.now();
    if (DONE_STATES.has(s0.state)) outcome = "complete";
    else if (hash && chain) {
      const tx = normalizeTx(chain, hash);
      // The same transaction checked a moment ago: answer from that, no new lookup.
      const recent = prior.find((r) => r.txHash === tx && r.chain === chain && now.getTime() - new Date(r.at).getTime() < REPORT_LIMITS.recheckMs);
      if (recent) outcome = recent.outcome;
      else ({ outcome, otherChain } = await this.checkReportedTx(s0, chain, tx));
    } else outcome = s0.state === "open" || s0.state === "awaiting_payment" || s0.state === "confirming" ? "status" : "needs_person";

    const escalations = prior.filter((r) => r.escalated).length;
    // A person looks when the check can't settle it, when the customer describes something else, or when they ask.
    let escalated = outcome === "needs_person" || outcome === "wrong_coin" || outcome === "wrong_network" || (outcome !== "complete" && (input.category === "other" || input.category === "wrong_amount" || !!input.askPerson));
    // The team already has this checkout's reports: no more alerts, same answer.
    if (escalated && escalations >= REPORT_LIMITS.escalations) escalated = false;
    if (escalated && outcome !== "wrong_coin" && outcome !== "wrong_network") outcome = outcome === "found" || outcome === "already_seen" ? outcome : "needs_person";

    const report: Report = {
      id: this.ports.random.id("rpt"),
      at: now,
      category: input.category,
      ...(hash && chain ? { txHash: normalizeTx(chain, hash), chain } : {}),
      outcome,
      escalated,
      ...(message ? { message } : {}),
      ...(contact ? { contact } : {}),
    };
    const saved = await this.mutate(id, (s) => {
      (s.reports ??= []).push(report);
      // The merchant hears that a person is looking, with no customer words or contact details.
      if (escalated) this.emit(s, "checkout.session.issue_reported", { report_id: report.id, category: report.category, outcome });
    });
    const m = await this.store.getMerchant(s0.merchantId);
    const ans = reportAnswer(outcome, { merchant: m?.name ?? "The store", ...(chain ? { chainName: CHAINS[chain].name } : {}), ...(otherChain ? { otherChainName: CHAINS[otherChain].name } : {}), state: saved?.state ?? s0.state });
    return { id: report.id, outcome, escalated, ...ans };
  }

  /** Reads one transaction from our own nodes and keeps only what reached this checkout's address. */
  private async checkReportedTx(s: Session, chain: ChainId, tx: string): Promise<{ outcome: ReportOutcome; otherChain?: ChainId }> {
    const lookup = this.ports.txLookup;
    const q = s.quote;
    const address = s.depositKey ? s.depositKey.slice(s.depositKey.indexOf(":") + 1) : null;
    // Wallet payments are matched by their on-chain reference, and need no address check: a person looks.
    if (!lookup || !q || !address) return { outcome: "needs_person" };
    let found: LookedUp[];
    try {
      const r = await lookup(chain, tx);
      if (r === null) return { outcome: "needs_person" };
      found = r;
    } catch {
      return { outcome: "not_yet_visible" };
    }
    const mine = found.filter((t) => normalizeKey(chain, t.to) === address);
    if (chain !== q.token.chain) {
      if (!mine.length) return { outcome: found.length ? "not_to_this_order" : "not_yet_visible" };
      // The right address on the wrong network: matched if it can be, exactly as when the watcher sees it.
      for (const t of mine) {
        const r = await this.rescue(chain, t.to, transferOf(t));
        if (r === "taken") await this.advanceOne(s.id);
        // "soon": it will be matched once it's confirmed there.
        if (r !== "no") return { outcome: "found" };
      }
      return { outcome: "wrong_network", otherChain: chain };
    }
    if (!mine.length) return { outcome: found.length ? "not_to_this_order" : "not_yet_visible" };
    const asked = normalizeKey(chain, q.token.address);
    const right = mine.filter((t) => normalizeKey(chain, t.token) === asked);
    if (!right.length) return { outcome: "wrong_coin" };
    const known = right.every((t) => s.deposits.some((d) => d.txHash.toLowerCase() === t.txHash.toLowerCase() && d.logIndex === t.logIndex));
    // Same door as the watcher: the deposit is checked in full when the session is evaluated.
    for (const t of right) await this.ingestDeposit(chain, t.to, transferOf(t));
    if (!known) await this.advanceOne(s.id);
    return { outcome: known ? "already_seen" : "found" };
  }

  /** One rating per checkout, after the customer's part is done. */
  async leaveFeedback(clientToken: string, input: { rating: number; comment?: string }): Promise<{ ok: true }> {
    const id = await this.sessionIdByToken(clientToken);
    if (!Number.isInteger(input.rating) || input.rating < 1 || input.rating > 5) throw new EngineError("INVALID_REQUEST", "rating must be 1 to 5");
    this.limit(`feedback:${id}`, { burst: 3, perSecond: 1 / 60 });
    const comment = input.comment ? cleanText(input.comment, 500) : "";
    const s = await this.mutate(id, (s) => {
      if (!DONE_STATES.has(s.state)) throw new EngineError("SESSION_CLOSED", "You can rate this once the payment is done.");
      if (s.feedback) return false;
      s.feedback = { rating: input.rating as Feedback["rating"], ...(comment ? { comment } : {}), at: this.ports.clock.now() };
    });
    if (!s) throw new EngineError("NOT_FOUND", "checkout not found");
    return { ok: true };
  }

  /**
   * The customer asks for an emailed receipt and agrees to RECEIPT_CONSENT.
   * Before the payment is final the address waits in the session; once it is
   * final (or straight away, if it already is) the receipt is queued.
   */
  /** The customer's name and country, for payments at or above `payerDetailsCents`. */
  async setPayer(clientToken: string, input: { name: string; country: string }): Promise<CheckoutView> {
    const id = await this.sessionIdByToken(clientToken);
    this.limit(`payer:${id}`, RECEIPT_LIMITS);
    const name = String(input.name ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim();
    const country = String(input.country ?? "").trim().toUpperCase();
    if (name.length < 2 || name.length > 100 || !/\p{L}/u.test(name)) throw new EngineError("INVALID_REQUEST", "Enter your full name.");
    if (!/^[A-Z]{2}$/.test(country)) throw new EngineError("INVALID_REQUEST", "Pick your country.");
    if (this.cfg.blockedCountries.includes(country)) throw new EngineError("FORBIDDEN", "We can't take payments from this country.");
    const s = await this.mutate(id, (s) => {
      if (s.state !== "open" && s.state !== "awaiting_payment") throw new EngineError("SESSION_CLOSED", "This checkout can no longer change.");
      if (s.deposits.length > 0 || s.routerEvents.length > 0) throw new EngineError("SESSION_CLOSED", "A payment has already been seen for this checkout.");
      s.payer = { name, country, at: this.ports.clock.now().toISOString() };
    });
    if (!s) throw new EngineError("NOT_FOUND", "checkout not found");
    return this.view(s);
  }

  async requestReceipt(clientToken: string, input: { email: string; consent: boolean; lang?: ConsentLanguage }): Promise<CheckoutView> {
    const id = await this.sessionIdByToken(clientToken);
    if (!this.ports.receipts) throw new EngineError("INVALID_REQUEST", "Emailed receipts aren't available for this payment.");
    if (input.consent !== true) throw new EngineError("INVALID_REQUEST", "Please agree to how we use your email first.");
    const email = (input.email ?? "").trim();
    if (!isEmail(email)) throw new EngineError("INVALID_REQUEST", "That email address doesn't look right.");
    this.limit(`receipt:${id}`, RECEIPT_LIMITS);
    const s = await this.mutate(id, (s) => {
      if (s.receipt?.queuedAt) throw new EngineError("SESSION_CLOSED", "Your receipt is already on its way.");
      if (s.state === "refunded" || s.state === "failed" || s.state === "held") throw new EngineError("SESSION_CLOSED", "A receipt isn't available for this payment.");
      s.receipt = { email, masked: maskEmail(email), consentAt: this.ports.clock.now(), consentVersion: input.lang && input.lang !== "en" ? `${RECEIPT_CONSENT_VERSION}/${input.lang}` : RECEIPT_CONSENT_VERSION };
      if (DONE_STATES.has(s.state)) this.queueReceipt(s);
    });
    if (!s) throw new EngineError("NOT_FOUND", "checkout not found");
    return this.view(s);
  }

  /** Moves the address out of the session into one outbox entry. Only while the session is being changed. */
  private queueReceipt(s: Session): void {
    const r = s.receipt;
    if (!r?.email || r.queuedAt) return;
    const out = this.pending.get(s);
    if (!out) throw new Error("a receipt can only be queued while a session is being changed");
    const now = this.ports.clock.now();
    const id = this.ports.random.id("rcpt");
    out.push({
      id,
      merchantId: s.merchantId,
      event: { id, type: "checkout.session.completed", created: Math.floor(now.getTime() / 1000), livemode: this.cfg.livemode, data: { session_id: s.id } },
      receipt: { to: r.email },
      attempts: 0,
      nextAt: now,
      status: "pending",
    });
    delete r.email;
    r.queuedAt = now;
  }

  /** Sends one queued receipt; the address is wiped from the entry whether it was sent or given up. */
  private async deliverReceipt(o: Outbox, now: Date): Promise<void> {
    const to = o.receipt?.to;
    const sid = String(o.event.data.session_id ?? "");
    const s = sid ? (await this.store.getSession(sid))?.value : undefined;
    const m = s ? await this.store.getMerchant(s.merchantId) : null;
    let sent = false;
    if (!to || !s || !m || !this.ports.receipts) o.lastError = "nothing to send";
    else {
      sent = await this.ports.receipts.send(this.receiptMail(to, s, m)).catch(() => false);
      if (!sent) o.lastError = "mail server refused or unreachable";
    }
    o.attempts++;
    if (sent) {
      o.status = "delivered";
      delete o.lastError;
    } else {
      const next = to && s && m ? nextWebhookAttempt(o.attempts, now, this.ports.random.float()) : null;
      if (next) o.nextAt = next;
      else o.status = "dead";
    }
    if (o.status !== "pending") o.receipt = { to: "" };
    await this.store.updateOutbox(o);
    if (s && o.status !== "pending") {
      await this.mutate(s.id, (x) => {
        if (!x.receipt) return false;
        if (sent) x.receipt.sentAt = now;
        else x.receipt.failedAt = now;
      });
    }
  }

  private receiptMail(to: string, s: Session, m: Merchant): ReceiptMail {
    const paidAt = [...s.history].reverse().find((h) => DONE_STATES.has(h.state))?.at ?? this.ports.clock.now();
    const chain = s.payment?.chain ?? s.quote?.token.chain;
    return {
      to,
      receiptId: s.id.replace(/^sess_/, "").toUpperCase(),
      merchantName: m.name,
      merchantDomain: m.domain,
      reference: s.reference,
      amountCents: s.amountCents,
      paidAt: new Date(paidAt),
      ...(s.card?.paid ? { byCard: true as const } : {}),
      ...(s.quote ? { paidWith: { amount: formatUnits(s.quote.payAmount, s.quote.token.decimals, 6), symbol: s.quote.token.symbol, chainName: CHAINS[s.quote.token.chain].name } } : {}),
      ...(s.payment?.txHash ? { txHash: s.payment.txHash } : {}),
      ...(chain ? { chain } : {}),
      testMode: !this.cfg.livemode,
      ...(this.cfg.siteUrl && m.receiptInvite !== false ? { invite: `${this.cfg.siteUrl.replace(/\/+$/, "")}/?ref=${this.referralCode(m)}` } : {}),
    };
  }

  /** Staff: reports a person still has to look at, newest first. */
  async openReports(limit = 100): Promise<{ session: Session; merchantName: string; report: Report }[]> {
    const ids = await this.store.attentionIds(limit);
    const out: { session: Session; merchantName: string; report: Report }[] = [];
    const names = new Map<string, string>();
    for (const id of ids) {
      const s = (await this.store.getSession(id))?.value;
      if (!s) continue;
      if (!names.has(s.merchantId)) names.set(s.merchantId, (await this.store.getMerchant(s.merchantId))?.name ?? s.merchantId);
      for (const r of s.reports ?? []) if (r.escalated && !r.resolved) out.push({ session: s, merchantName: names.get(s.merchantId) as string, report: r });
    }
    return out.sort((a, b) => new Date(b.report.at).getTime() - new Date(a.report.at).getTime());
  }

  /** Staff: closes a report with a note. */
  async resolveReport(sessionId: string, reportId: string, by: string, note: string): Promise<Report> {
    let done: Report | undefined;
    await this.mutate(sessionId, (s) => {
      const r = (s.reports ?? []).find((x) => x.id === reportId);
      if (!r || !r.escalated) throw new EngineError("NOT_FOUND", "report not found");
      if (r.resolved) return false;
      r.resolved = { at: this.ports.clock.now(), by, note: cleanText(note, 600) };
      done = r;
    });
    if (!done) throw new EngineError("NOT_FOUND", "report not found");
    return done;
  }

  /* ---------- sandbox only ---------- */

  /**
   * A sandbox checkout of the project holding this key. Anywhere but the sandbox every sandbox call
   * answers "not found", exactly like a route that doesn't exist.
   */
  async sandboxSession(apiKey: string, id: string): Promise<Session> {
    if (!this.cfg.sandbox || this.cfg.livemode) throw new EngineError("NOT_FOUND", "not found");
    const m = await this.authenticate(apiKey, "sessions:write");
    const st = typeof id === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(id) ? await this.store.getSession(id) : null;
    if (!st || st.value.merchantId !== m.id) throw new EngineError("NOT_FOUND", "session not found");
    return st.value;
  }

  /** Quotes a sandbox checkout as if the customer had picked a coin. */
  async sandboxQuote(apiKey: string, id: string, pick: { chain: ChainId; token: string; mode: PaymentMode }): Promise<Session> {
    await this.sandboxSession(apiKey, id);
    await this.quoteById(id, pick);
    return this.sandboxSession(apiKey, id);
  }

  /** Ends a sandbox checkout's payment window now, as if its hour had passed. */
  async sandboxExpire(apiKey: string, id: string): Promise<Session> {
    await this.sandboxSession(apiKey, id);
    await this.mutate(id, (s) => {
      if (s.state !== "open" && s.state !== "awaiting_payment" && s.state !== "confirming") return false;
      const now = this.ports.clock.now();
      s.expiresAt = now;
      if (s.quote && s.quote.expiresAt > now) s.quote.expiresAt = now;
    });
    return this.sandboxAdvance(apiKey, id);
  }

  /** Runs one sandbox checkout through what the next tick would do for it, including its payout and webhooks. */
  async sandboxAdvance(apiKey: string, id: string): Promise<Session> {
    await this.sandboxSession(apiKey, id);
    await this.advanceOne(id);
    const s = await this.sandboxSession(apiKey, id);
    if (s.state === "forwarding" && !s.forward?.hashes.length) await this.sendForwards([s], this.ports.clock.now());
    await this.deliverWebhooks();
    return this.sandboxSession(apiKey, id);
  }

  /* ---------- chain events in ---------- */

  /** Whether Recievr ever handed this address out for a payment. */
  async isDepositAddress(chainId: ChainId, address: string): Promise<boolean> {
    return (await this.store.sessionIdBy("deposit", `${chainId}:${normalizeKey(chainId, address)}`)) !== null;
  }

  /** A watcher saw a transfer into a deposit address. Unknown addresses are ignored. */
  async ingestDeposit(chainId: ChainId, address: string, t: DepositTransfer): Promise<boolean> {
    // A transfer of nothing is never a payment: it is how address poisoning fills a history, and counting it would
    // let a stranger lock a checkout ("a payment has been seen"). Coin dust worth less than its own spending fee too.
    if (t.amount <= 0n) return false;
    const min = MIN_COUNTED_COIN[chainId];
    if (min !== undefined && t.token === NATIVE && t.amount < min) return false;
    const id = await this.store.sessionIdBy("deposit", `${chainId}:${normalizeKey(chainId, address)}`);
    if (!id) return (await this.rescue(chainId, address, t, true)) === "taken";
    return (
      (await this.mutate(id, (s) => {
        const known = s.deposits.some((x) => x.txHash.toLowerCase() === t.txHash.toLowerCase() && x.logIndex === t.logIndex);
        if (!known && s.deposits.length >= MAX_TRANSFERS_PER_CHECKOUT) return void noteOnce(s, `more than ${MAX_TRANSFERS_PER_CHECKOUT} transfers to this address: later ones need a person`);
        upsert(s.deposits, t);
      })) !== null
    );
  }

  /**
   * Money that reached a checkout's address on another EVM network than the one the customer was shown. The address
   * comes from one key, so it is the same on every EVM network and belongs to this one checkout on all of them.
   *
   * It is taken as if the customer had picked that network, and only where they could have: the network is watched,
   * the signer's key for this address reaches it, the business has a payout address on it, and nothing has arrived
   * for this checkout yet. Then it goes through every normal check (coin, peg, amount, depth, screening) there.
   *
   * One transfer must cover the whole price and already be final. Otherwise anyone who saw the address could send
   * a cent on another network and move the checkout away from the customer who is about to pay it.
   *
   * Anything else goes to a person, once per transaction.
   */
  private async rescue(chainId: ChainId, address: string, t: DepositTransfer, flag = false): Promise<"taken" | "soon" | "no"> {
    if (CHAINS[chainId]?.family !== "evm" || !t.canonical || !t.succeeded) return "no";
    const key = normalizeKey(chainId, address);
    let id: string | null = null;
    for (const c of this.cfg.depositChains) {
      if (c === chainId || CHAINS[c].family !== "evm") continue;
      if ((id = await this.store.sessionIdBy("deposit", `${c}:${key}`))) break;
    }
    if (!id) return "no";
    const token = findVerified(chainId, t.token);
    if (!token) return "no";
    const m0 = (await this.store.getSession(id))?.value.merchantId;
    const m = m0 ? await this.store.getMerchant(m0) : null;
    if (!m) return "no";
    let result: "taken" | "soon" | "no" = "no";
    await this.mutate(id, (s) => {
      result = "no";
      const q = s.quote;
      const now = this.ports.clock.now();
      const from = q?.token.chain;
      if (!q || q.mode !== "deposit" || !from || from === chainId) return false;
      const terms = this.termsOn(s, q, token);
      const main = s.away?.home.token.chain ?? s.settlementToken.chain;
      const possible =
        (s.state === "awaiting_payment" || s.state === "expired") &&
        s.deposits.length === 0 &&
        !s.tunnel &&
        s.depositIndex !== undefined &&
        this.cfg.depositChains.includes(chainId) &&
        (token.address !== NATIVE || this.cfg.nativeDepositChains.includes(chainId)) &&
        this.sameKeyOn(chainId, s.depositIndex, key) &&
        this.walletFor(chainId, s.vault) !== undefined &&
        (chainId === main || this.awayPayout(m, chainId, now) !== null) &&
        terms !== null &&
        t.amount >= terms - (terms * BigInt(toleranceFor(s.amountCents, this.cfg))) / BigInt(s.amountCents);
      if (possible && t.depth < confirmationsFor(chainId, s.amountCents)) {
        result = "soon";
        return false;
      }
      if (!possible) {
        if (!flag || !worthLooking(token, t.amount)) return false;
        return this.flagStray(s, chainId, t);
      }
      this.aim(s, m, chainId, now);
      const required = requiredSettlement(s.amountCents, s.settlementToken);
      const same = isSameToken(token, s.settlementToken);
      const minOut = same || token.class !== "usd-stable" ? required : (required * BigInt(10_000 - this.cfg.stableSwapToleranceBps)) / 10_000n;
      s.quote = { mode: "deposit", token, payAmount: terms as bigint, minOut, expiresAt: q.expiresAt, depositAddress: normalizeAddress(chainId, address), uri: null };
      s.depositKey = `${chainId}:${key}`;
      s.movedFrom = from;
      s.notes.push(`sent on ${CHAINS[chainId].name} instead of ${CHAINS[from].name}: matched to this checkout`);
      upsert(s.deposits, t);
      result = "taken";
    });
    return result;
  }

  /** What this coin on another network has to amount to, or null when the price shown says nothing about it. */
  private termsOn(s: Session, q: SessionQuote, token: Token): bigint | null {
    if (token.class === "usd-stable") return centsToUnits(s.amountCents, token.decimals);
    // The same coin at the same locked price. Any other coin was never priced for this customer.
    return token.symbol === q.token.symbol && token.decimals === q.token.decimals && q.token.class === token.class ? q.payAmount : null;
  }

  /** Does the key the signer would use on this network own this very address? Never assumed. */
  private sameKeyOn(chain: ChainId, index: number, key: string): boolean {
    const own = this.ports.deposits.addressAt?.(chain, index);
    return !!own && normalizeKey(chain, own) === key;
  }

  /** Puts money that arrived on another network, and can't be matched on its own, in front of a person. */
  private flagStray(s: Session, chain: ChainId, t: DepositTransfer): boolean {
    const tx = normalizeTx(chain, t.txHash);
    const seen = s.reports ?? [];
    if (seen.some((r) => r.txHash === tx && r.chain === chain && r.outcome === "wrong_network")) return false;
    if (t.depth < confirmationsFor(chain, s.amountCents)) return false;
    if (seen.filter((r) => r.escalated).length >= REPORT_LIMITS.escalations) return false;
    const report: Report = { id: this.ports.random.id("rpt"), at: this.ports.clock.now(), category: "wrong_coin", txHash: tx, chain, outcome: "wrong_network", escalated: true };
    (s.reports ??= []).push(report);
    noteOnce(s, `money reached this address on ${CHAINS[chain].name} and needs a person: ${tx}`);
    this.emit(s, "checkout.session.issue_reported", { report_id: report.id, category: report.category, outcome: report.outcome });
    return true;
  }

  /** A watcher saw a `Paid` log. Matched to a session by its reference; checked in full at evaluation. */
  async ingestRouterEvent(e: RouterPaidEvent): Promise<boolean> {
    const id = await this.store.sessionIdBy("ref", e.ref.toLowerCase());
    if (!id) return false;
    return (await this.mutate(id, (s) => upsert(s.routerEvents, e))) !== null;
  }

  /** A watcher read the conversion's output. Counted only if it is one of our own broadcasts. */
  async ingestConversionResult(sessionId: string, r: { txHash: string; outAmount: bigint; depth: number; canonical: boolean; succeeded: boolean }): Promise<boolean> {
    let ours = false;
    await this.mutate(sessionId, (s) => {
      if (!s.conversion || !s.conversion.hashes.some((h) => h.toLowerCase() === r.txHash.toLowerCase())) return false;
      ours = true;
      if (!r.canonical || !r.succeeded) delete s.conversion.realizedOut;
      else if (r.depth >= confirmationsFor(s.settlementToken.chain, s.amountCents)) s.conversion.realizedOut = r.outAmount;
    });
    return ours;
  }

  /** A watcher saw a transfer out of the hot wallet. */
  async ingestForwardTransfer(sessionId: string, t: ChainTransfer): Promise<boolean> {
    let ours = false;
    await this.mutate(sessionId, (s) => {
      if (!s.forward) return false;
      ours = true;
      const i = s.forward.transfers.findIndex((x) => x.txHash === t.txHash && x.logIndex === t.logIndex);
      if (i >= 0) s.forward.transfers[i] = t;
      else s.forward.transfers.push(t);
    });
    return ours;
  }

  /**
   * Load, change, save with the version check, retry on conflict. Events
   * raised during the change are saved in the same transaction. A change
   * function returning false means "nothing to do".
   */
  private async mutate(id: string, fn: (s: Session) => unknown): Promise<Session | null> {
    for (let attempt = 0; attempt < 4; attempt++) {
      const st = await this.store.getSession(id);
      if (!st) return null;
      const s = st.value;
      const events: Outbox[] = [];
      this.pending.set(s, events);
      const before = encode(s);
      if ((await fn(s)) === false) return s;
      if (events.length === 0 && encode(s) === before) return s;
      try {
        await this.store.saveSession(s, st.version, events);
        return s;
      } catch (err) {
        if (!(err instanceof ConflictError)) throw err;
      }
    }
    throw new EngineError("BUSY", `session ${id} is busy; try again`);
  }

  /* ---------- the loop ---------- */

  /** Advances every open session and delivers due webhooks. Safe to run as often as wanted. */
  async tick(batch = 500): Promise<void> {
    const waiting: Session[] = [];
    for (const id of await this.store.openSessionIds(batch)) {
      try {
        const s = await this.mutate(id, async (s) => {
          try {
            await this.advance(s);
          } catch (err) {
            noteOnce(s, `advance failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        });
        if (s?.state === "forwarding" && !s.forward?.hashes.length) waiting.push(s);
      } catch (err) {
        if (!(err instanceof EngineError && err.code === "BUSY")) throw err; // another worker has it; next tick
      }
    }
    await this.sendForwards(waiting, this.ports.clock.now());
    await this.deliverWebhooks();
  }

  /** Moves one checkout forward now, as the next tick would. Payouts and webhooks still go on the tick. */
  private async advanceOne(id: string): Promise<void> {
    await this.mutate(id, async (s) => {
      try {
        await this.advance(s);
      } catch (err) {
        noteOnce(s, `advance failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }).catch((err) => {
      if (!(err instanceof EngineError && err.code === "BUSY")) throw err;
    });
  }

  private async advance(s: Session): Promise<void> {
    const now = this.ports.clock.now();
    // Nobody paid, and nothing sent now would count: the buyer's address has no more use.
    if (s.delivery && s.state === "expired" && now.getTime() > s.expiresAt.getTime() + this.cfg.lateWindowSeconds * 1000) delete s.delivery;
    if (s.state === "open") {
      // Nobody picked a coin. The merchant is told, as for any other checkout that closes empty.
      if (now >= s.expiresAt && !(await this.holds(s, now)) && this.apply(s, "window_closed_empty")) this.emit(s, "checkout.session.expired", {});
      return;
    }
    const q = s.quote;
    if (!q) return;
    if (["awaiting_payment", "confirming", "expired", "underpaid", "held", "paid"].includes(s.state)) {
      if (q.mode === "wallet" || q.mode === "local") this.evaluateWallet(s, q, now, (await this.store.getMerchant(s.merchantId)) as Merchant, await this.holds(s, now));
      else await this.evaluateDeposits(s, q, now);
    }
    if (q.mode === "deposit" && s.sameCoin) {
      if (s.state === "paid") await this.startSweep(s, q);
      if (s.state === "converting") await this.finishSweep(s);
    } else if (q.mode === "deposit" && s.tunnel) {
      if (paysDirect(s.tunnel.chain)) {
        if (s.state === "paid" || s.state === "converting") await this.startDirect(s, q, now);
      } else if (s.state === "paid") await this.startTunnel(s, q);
      if (s.state === "converting") this.finishTunnel(s);
    } else if (q.mode === "deposit") {
      if (s.state === "paid") await this.startConversion(s, q);
      if (s.state === "converting") this.finishConversion(s);
      if (s.state === "forwarding") await this.forward(s, now);
    }
  }

  /** `held`: a local payment is still being settled, so the checkout can't run out yet. */
  private evaluateWallet(s: Session, q: SessionQuote, now: Date, m: Merchant, held: boolean): void {
    const router = q.mode === "local" ? (s.local?.contract ?? (this.cfg.local?.address as string)) : (this.cfg.routers[q.token.chain] as string);
    // An address shown earlier for this checkout was paid too: nothing else would ever mention it.
    if (q.mode === "local" && s.deposits.length) noteOnce(s, "crypto also reached this checkout's address while it was being paid with local money: a person needs to look");
    const split = splitFee(q.minOut, this.cfg.feeBps);
    const r = evaluateWalletPayment(
      {
        chain: s.settlementToken.chain,
        router,
        ref: s.ref,
        merchant: s.local?.merchant ?? s.payTo ?? m.settlement.address,
        token: s.settlementToken.address,
        merchantAmount: split.merchant,
        feeAmount: split.fee,
        expiresAt: q.expiresAt < s.expiresAt ? s.expiresAt : q.expiresAt,
      },
      s.routerEvents,
      now,
      s.state === "paid" || s.state === "settled" ? "paid" : undefined,
    );
    const best = s.routerEvents.filter((e) => e.canonical && e.succeeded).reduce((d, e) => Math.max(d, e.depth), 0);
    s.progress = { have: Math.min(best, CHAINS[s.settlementToken.chain].confirmations), need: CHAINS[s.settlementToken.chain].confirmations };
    for (const d of r.duplicates) if (!s.duplicates.includes(d.txHash)) {
      s.duplicates.push(d.txHash);
      this.emit(s, "checkout.session.refund_due", { tx_hash: d.txHash, reason: "duplicate_payment" });
    }
    switch (r.status) {
      case "confirming":
        if (this.apply(s, "payment_seen")) this.emit(s, "checkout.session.payment_detected", { mode: q.mode, confirmations_needed: CHAINS[s.settlementToken.chain].confirmations });
        break;
      case "paid":
        s.payment = { txHash: (r.payment as RouterPaidEvent).txHash, chain: s.settlementToken.chain };
        this.apply(s, "payment_confirmed");
        // The router already paid the merchant inside the customer's transaction.
        if (this.apply(s, "settled_direct")) this.emit(s, "checkout.session.completed", { mode: q.mode, tx_hash: s.payment.txHash });
        break;
      case "expired":
        if (!held && s.state === "awaiting_payment" && now >= s.expiresAt && this.apply(s, "window_closed_empty")) this.emit(s, "checkout.session.expired", {});
        break;
      case "reorged":
        this.apply(s, "payment_reorged");
        break;
    }
  }

  private async evaluateDeposits(s: Session, q: SessionQuote, now: Date): Promise<void> {
    const chainId = q.token.chain;
    // A payment whose sender couldn't be found can't be screened: it stands for a flagged sender, so it is held
    // for a person and never paid on. Its money is still counted and kept.
    // Paid out directly, nothing is swapped: another coin at this address is kept for a person, never counted as this one.
    const counted = paysDirect(chainId) ? s.deposits.filter((d) => sameAddress(chainId, d.token, q.token.address)) : s.deposits;
    for (const d of s.deposits) if (!counted.includes(d)) noteOnce(s, `another coin (${d.token}) arrived in ${d.txHash}: set aside for review`);
    const deposits = counted.map((d) => (d.senders.length ? d : { ...d, senders: [UNKNOWN_SENDER] }));
    const senders = [...new Set(deposits.flatMap((d) => d.senders))].filter((a) => a !== UNKNOWN_SENDER);
    const flagged = new Set<string>(deposits.some((d) => d.senders[0] === UNKNOWN_SENDER) ? [UNKNOWN_SENDER] : []);
    for (const a of senders) {
      const k = `${chainId}:${a}`;
      let hit = this.flaggedCache.get(k);
      if (hit === undefined) {
        hit = await this.ports.screening.isFlagged(chainId, a);
        this.flaggedCache.set(k, hit);
      }
      if (hit) flagged.add(a);
    }
    // Which dollar coins in these transfers hold their peg right now, from the live price sources.
    const onPeg = new Set<string>();
    for (const tok of new Set(s.deposits.map((d) => d.token))) {
      const known = findVerified(chainId, tok);
      if (known?.class !== "usd-stable") continue;
      const f = await this.ports.tokens.facts(chainId, tok).catch(() => null);
      const dev = f?.parityDeviationBps;
      if (dev !== undefined && Math.abs(dev) <= DEFAULT_TOKEN_LIMITS.maxParityDeviationBps) onPeg.add(tok);
    }
    const hot = this.walletFor(chainId, s.vault);
    const r = evaluateDeposit(
      { chain: chainId, amountCents: s.amountCents, toleranceCents: toleranceFor(s.amountCents, this.cfg), expiresAt: q.expiresAt < s.expiresAt ? s.expiresAt : q.expiresAt, quote: { token: q.token.address, payAmount: q.payAmount, expiresAt: q.expiresAt } },
      deposits,
      now,
      { flaggedSenders: flagged, stableAtParity: (t) => onPeg.has(t), trusted: hot ? [hot] : [], dustCents: this.cfg.dustCents },
      s.state === "paid" ? "paid" : undefined,
    );
    s.progress = { have: r.status === "paid" ? r.requiredConfirmations : Math.min(r.pendingDepth, r.requiredConfirmations), need: r.requiredConfirmations };
    if (r.valuedCents > 0) s.receivedCents = r.valuedCents;
    for (const x of r.rejected) noteOnce(s, `ignored transfer ${x.transfer.txHash}: ${x.reason}`);
    for (const x of r.unsupported) noteOnce(s, `unsupported token ${x.token} in ${x.txHash}: set aside for review`);

    switch (r.status) {
      case "seen":
        if ((s.state === "awaiting_payment" || s.state === "expired") && this.apply(s, "payment_seen")) {
          this.emit(s, "checkout.session.payment_detected", { mode: "deposit", confirmations_needed: r.requiredConfirmations });
        }
        break;
      case "paid":
        if (s.state !== "paid") {
          const txHash = firstCountedTx(s.deposits) ?? "";
          if (this.apply(s, "payment_confirmed")) {
            s.payment = { txHash, chain: chainId };
            this.emit(s, "checkout.session.completed", { mode: "deposit", tx_hash: txHash, received_cents: r.valuedCents, overpaid_cents: r.overpaidCents, ...(s.movedFrom ? { paid_on: chainId, asked_on: s.movedFrom } : {}) });
          }
        }
        break;
      case "held":
        if (this.apply(s, "funds_flagged")) this.emit(s, "checkout.session.held", { reason: "screening" });
        break;
      case "underpaid":
        if (this.apply(s, "window_closed_short")) {
          // The address stays watched: a top-up of the missing amount completes the order.
          this.emit(s, "checkout.session.underpaid", { amount_cents: s.amountCents, received_cents: r.valuedCents, shortfall_cents: s.amountCents - r.valuedCents });
        }
        break;
      case "awaiting":
        // What was confirming left the chain (a reorganisation): back to waiting, so the window can still close.
        if (s.state === "confirming") this.apply(s, "payment_reorged");
        break;
      case "expired":
        if (s.state === "confirming") this.apply(s, "payment_reorged");
        if (s.state === "awaiting_payment" && !(await this.holds(s, now)) && this.apply(s, "window_closed_empty")) this.emit(s, "checkout.session.expired", {});
        break;
      case "reorged":
        this.apply(s, "payment_reorged");
        break;
      case "pending_conversion":
        noteOnce(s, "funds arrived without a locked price; valued at conversion");
        break;
    }
    if (r.status === "paid") s.conversion ??= { hashes: [], attempts: 0, amountIn: countedAmount(s, q, r) };
  }

  /** Addresses to watch now: open checkouts, plus closed ones still inside the late-payment window. */
  async watchedDepositKeys(): Promise<string[]> {
    const retireBefore = new Date(this.ports.clock.now().getTime() - this.cfg.lateWindowSeconds * 1000);
    const keys = await this.store.watchedDepositKeys(retireBefore);
    // An EVM address is the same on every EVM network, so each is watched on all of them: money sent on the wrong
    // one is seen (see rescue).
    const evm = this.cfg.depositChains.filter((c) => CHAINS[c].family === "evm");
    const all = new Set(keys);
    for (const k of keys) {
      const at = k.indexOf(":");
      if (CHAINS[k.slice(0, at) as ChainId]?.family === "evm") for (const c of evm) all.add(`${c}:${k.slice(at + 1)}`);
    }
    return [...all];
  }

  /**
   * The tunnel is used when this chain has one, the payment settles on the
   * same chain, and the merchant's address is past its 24-hour wait. The
   * forwarder fixes the destination for good, so a just-changed address is
   * never baked into one.
   */
  /** Everything that must be true before anyone is given an address on a network paid out directly. */
  private async checkDirect(s: Session, pick: { chain: ChainId; token: string; mode: PaymentMode }, payout: SettlementAddress, now: Date): Promise<void> {
    const no = (why: string) => new EngineError("QUOTE_REFUSED", why);
    const tok = s.settlementToken;
    if (pick.mode !== "deposit") throw no("Paying from a connected wallet isn't available on this network. Send to an address instead.");
    // Nothing is swapped here, so only the coin the business is paid in.
    if (pick.token !== tok.address) throw no(`On ${CHAINS[pick.chain].name}, this shop takes ${tok.symbol}. Pick it instead.`);
    const to = s.payTo ?? payout.address;
    const ready =
      !!this.ports.signer.payDirect &&
      !!this.cfg.hotWallets[pick.chain] &&
      tok.chain === pick.chain &&
      to !== this.cfg.hotWallets[pick.chain] &&
      ((this.cfg.sandbox && !this.cfg.livemode) || canForwardTo(payout, now)) &&
      (await this.payableWallet(pick.chain, to));
    if (!ready) throw no("This network isn't available right now. Try another one.");
  }
  private async payableWallet(chain: ChainId, address: string): Promise<boolean> {
    return !!this.ports.walletExists && (await this.ports.walletExists(chain, address).catch(() => false));
  }

  /** Networks a business can add a payout address for on this server. */
  payoutNetworks(): ChainId[] {
    return [...RECEIVING_CHAINS, ...this.cfg.depositChains.filter(paysDirect)];
  }

  /** What each side gets from `gross`: the same split when it is paid as when it is checked. */
  private directSplit(s: Session, gross: bigint) {
    return this.payoutSplit(s, gross);
  }

  /**
   * Asks the signer to pay a checkout from its own address. Asked again, with the same key, only when nothing has
   * been seen for a while: a Solana transaction that doesn't land soon never will, and the signer replaces it.
   */
  private async startDirect(s: Session, q: SessionQuote, now: Date): Promise<void> {
    const conv = s.conversion as NonNullable<Session["conversion"]>;
    const t = s.tunnel as NonNullable<Session["tunnel"]>;
    const again = conv.hashes.length > 0;
    if (again && (now.getTime() - (conv.askedAt?.getTime() ?? 0) < DIRECT_RETRY_MS)) return;
    const feeTo = this.cfg.hotWallets[t.chain];
    if (!this.ports.signer.payDirect || !feeTo) return void noteOnce(s, "payout waiting: this signer can't send on this network");
    if (!q.depositAddress || s.depositIndex === undefined || conv.amountIn <= 0n) return void noteOnce(s, "payout waiting: no deposit address");
    // Frozen on the first ask, so every ask with this key is for exactly the same payment.
    conv.minOut ??= conv.amountIn;
    const split = this.directSplit(s, conv.minOut);
    if (split.merchant <= 0n) return void noteOnce(s, "payout waiting: less than the fee");
    conv.askedAt = now;
    try {
      const signer = this.ports.signer as SignerPort & { payDirect: NonNullable<SignerPort["payDirect"]> };
      const { txHash } = await signer.payDirect({ idempotencyKey: `direct:${s.id}`, chain: t.chain, token: s.settlementToken, source: { address: q.depositAddress, index: s.depositIndex }, to: t.intent.merchant, toAmount: split.merchant, feeTo, feeAmount: split.fee });
      if (!conv.hashes.includes(txHash)) conv.hashes.push(txHash);
      if (!again) this.apply(s, "conversion_started");
    } catch (err) {
      // Already sent once: a failure to ask again says nothing about whether that one landed, so it never fails the payment.
      if (again) noteOnce(s, `payout not seen yet, and the signer couldn't be asked again: ${(err as Error).message}`);
      else this.signerFailure(s, conv, err);
    }
  }

  private tunnelIntent(s: Session, m: Merchant, chain: ChainId, now: Date): TunnelIntent | null {
    if (!this.ports.tunnel || !this.ports.signer.flush) return null;
    if (s.settlementToken.chain !== chain) return null;
    if (!canForwardTo(s.away?.payout ?? m.settlement, now)) return null;
    const intent = { ref: s.ref, merchant: s.payTo ?? m.settlement.address, token: s.settlementToken.address };
    return this.ports.tunnel.address(chain, intent) ? intent : null;
  }

  /** Asks the relayer to push the payment on. It can only reach the merchant; Recievr's fee is split off on chain. */
  private async startTunnel(s: Session, q: SessionQuote): Promise<void> {
    const conv = s.conversion as NonNullable<Session["conversion"]>;
    const t = s.tunnel as NonNullable<Session["tunnel"]>;
    if (conv.hashes.length > 0) return;
    const same = isSameToken(q.token, s.settlementToken);
    const minOut = same ? conv.amountIn : conv.amountIn >= q.payAmount ? q.minOut : (q.minOut * conv.amountIn) / q.payAmount;
    try {
      // Called on the signer itself: a real signer is a class whose methods need `this`.
      const signer = this.ports.signer as SignerPort & { flush: NonNullable<SignerPort["flush"]> };
      const { txHash } = await signer.flush({ idempotencyKey: `flush:${s.id}`, chain: t.chain, intent: t.intent, tokenIn: q.token, amountIn: conv.amountIn, minOut });
      conv.hashes.push(txHash);
      conv.minOut = minOut;
      this.apply(s, "conversion_started");
    } catch (err) {
      this.signerFailure(s, conv, err);
    }
  }

  /**
   * Settled when the chain shows the merchant's own token leaving the
   * forwarder for the merchant, in the transaction we asked for, at depth.
   */
  private finishTunnel(s: Session): void {
    const conv = s.conversion as NonNullable<Session["conversion"]>;
    const t = s.tunnel as NonNullable<Session["tunnel"]>;
    const forwarder = (s.quote as SessionQuote).depositAddress as string;
    const ours = new Set(conv.hashes.map((h) => h.toLowerCase()));
    const need = paysDirect(t.chain) ? this.directSplit(s, conv.minOut ?? 0n).merchant : splitFee(conv.minOut ?? 0n, this.cfg.feeBps).merchant;
    const hits = t.transfers.filter(
      (x) => ours.has(x.txHash.toLowerCase()) && x.canonical && x.succeeded && sameAddress(t.chain, x.token, t.intent.token) && sameAddress(t.chain, x.from, forwarder),
    );
    const toMerchant = hits.filter((x) => sameAddress(t.chain, x.to, t.intent.merchant));
    const paid = toMerchant.reduce((a, x) => a + x.amount, 0n);
    const fee = hits.filter((x) => !sameAddress(t.chain, x.to, t.intent.merchant)).reduce((a, x) => a + x.amount, 0n);
    const depth = toMerchant.reduce((d, x) => Math.min(d, x.depth), Number.MAX_SAFE_INTEGER);
    if (toMerchant.length === 0 || paid < need || depth < CHAINS[t.chain].confirmations) return;
    conv.realizedOut = paid + fee;
    this.apply(s, "conversion_done");
    if (this.apply(s, "forward_confirmed")) {
      this.emit(s, "payout.settled", { chain: t.chain, to: t.intent.merchant, amount: paid.toString(), fee: fee.toString(), tx_hash: toMerchant[0]?.txHash, direct: true });
    }
  }

  /** A transfer inside a tunnel push we asked for, read from the chain by transaction hash. */
  async ingestTunnelTransfer(sessionId: string, x: ChainTransfer): Promise<boolean> {
    const s = await this.mutate(sessionId, (s) => {
      if (!s.tunnel) return false;
      const i = s.tunnel.transfers.findIndex((y) => y.txHash === x.txHash && y.logIndex === x.logIndex);
      if (i >= 0) s.tunnel.transfers[i] = x;
      else s.tunnel.transfers.push(x);
      return true;
    });
    return !!s?.tunnel;
  }

  private async startConversion(s: Session, q: SessionQuote): Promise<void> {
    const conv = s.conversion as NonNullable<Session["conversion"]>;
    if (conv.hashes.length > 0) return;
    if (isSameToken(q.token, s.settlementToken)) {
      // Paid in the settlement coin itself: nothing to convert, but the money is still on its deposit address.
      // It is collected into the company wallet first; the forward waits until that transfer is confirmed on chain.
      if (q.depositAddress && s.depositIndex !== undefined) {
        try {
          const w = this.wallet(q.token.chain, s.vault);
          if (!w) throw new Error(`no wallet on ${q.token.chain}`);
          if (!this.ports.signer.collect) throw new Error("this signer can't collect from deposit addresses");
          const { txHash } = await this.ports.signer.collect({ idempotencyKey: `collect:${s.id}`, chain: q.token.chain, token: q.token, amount: conv.amountIn, source: { address: q.depositAddress, index: s.depositIndex }, recipient: w.address, ...(w.vault !== undefined ? { vault: w.vault } : {}) });
          conv.hashes.push(txHash);
          this.apply(s, "conversion_started");
        } catch (err) {
          this.signerFailure(s, conv, err);
        }
        return;
      }
      conv.realizedOut = conv.amountIn;
      this.apply(s, "conversion_started");
      return;
    }
    const minOut = conv.amountIn >= q.payAmount ? q.minOut : (q.minOut * conv.amountIn) / q.payAmount;
    try {
      const w = this.wallet(q.token.chain, s.vault);
      if (!w) throw new Error(`no wallet on ${q.token.chain}`);
      const source = q.depositAddress && s.depositIndex !== undefined ? { source: { address: q.depositAddress, index: s.depositIndex } } : {};
      const { txHash } = await this.ports.signer.convert({ idempotencyKey: `convert:${s.id}`, chain: q.token.chain, from: q.token, to: s.settlementToken, amountIn: conv.amountIn, minOut, recipient: w.address, ...(w.vault !== undefined ? { vault: w.vault } : {}), ...source });
      conv.hashes.push(txHash);
      this.apply(s, "conversion_started");
    } catch (err) {
      this.signerFailure(s, conv, err);
    }
  }

  private finishConversion(s: Session): void {
    const conv = s.conversion as NonNullable<Session["conversion"]>;
    if (conv.realizedOut !== undefined) {
      s.forward ??= { hashes: [], attempts: 0, transfers: [] };
      this.apply(s, "conversion_done");
    }
  }

  /** The company's own wallet on `chain`, or the shared one when it has none there. */
  walletFor(chain: ChainId, vault?: number): string | undefined {
    return this.wallet(chain, vault)?.address;
  }

  private wallet(chain: ChainId, vault?: number): { address: string; vault?: number } | null {
    if (vault !== undefined && this.ports.vaults) {
      const address = this.ports.vaults.address(chain, vault);
      if (address) return { address, vault };
    }
    const shared = this.cfg.hotWallets[chain];
    return shared ? { address: shared } : null;
  }

  /** The fee on a payment Recievr pays out itself: the percentage, or the minimum when that is more. */
  private payoutSplit(s: Session, gross: bigint) {
    return splitFee(gross, this.cfg.feeBps, minFeeUnits(s.settlementToken, this.cfg.feeMinCents));
  }

  private forwardDelayMs(): number {
    const lo = this.cfg.forwardDelayMinSeconds;
    const hi = Math.max(lo, this.cfg.forwardDelayMaxSeconds);
    return Math.round((lo + this.ports.random.float() * (hi - lo)) * 1000);
  }

  /** A converted payment waits for its batch; once sent, it settles when the chain shows our transfer at depth. */
  private async forward(s: Session, now: Date): Promise<void> {
    const fwd = (s.forward ??= { hashes: [], attempts: 0, transfers: [] });
    if (!fwd.plan) {
      fwd.dueAt ??= new Date(now.getTime() + this.forwardDelayMs());
      return;
    }
    if (fwd.hashes.length === 0) return;
    const from = fwd.plan.from ?? (this.cfg.hotWallets[fwd.plan.chain] as string);
    if (evaluateForward(fwd.plan, from, fwd.hashes, fwd.transfers) === "settled" && this.apply(s, "forward_confirmed")) {
      const b = fwd.batch;
      this.emit(s, "payout.settled", {
        chain: fwd.plan.chain,
        to: fwd.plan.to,
        amount: (b?.share ?? fwd.plan.merchantAmount).toString(),
        fee: (b?.fee ?? fwd.plan.feeAmount).toString(),
        tx_hash: fwd.hashes[0],
        ...(b ? { batch_id: b.id, batch_size: b.members.length, batch_amount: fwd.plan.merchantAmount.toString() } : {}),
      });
    }
  }

  /**
   * Pays companies in batches. Once the first of a company's waiting payments
   * is due, all of them go out in one transfer from its own wallet, so the
   * amount on chain is a sum of several orders and the time matches none.
   */
  private async sendForwards(waiting: Session[], now: Date): Promise<void> {
    // Batches already formed but not sent: a signer retry, or a restart part-way.
    const formed = new Map<string, Session>();
    const fresh = new Map<string, Session[]>();
    const merchants = new Map<string, Merchant | null>();
    for (const s of waiting) {
      const f = s.forward;
      if (s.state !== "forwarding" || !f || f.hashes.length > 0) continue;
      if (f.plan) {
        if (!formed.has(f.plan.idempotencyKey)) formed.set(f.plan.idempotencyKey, s);
        continue;
      }
      if (!f.dueAt || s.conversion?.realizedOut === undefined) continue;
      if (!merchants.has(s.merchantId)) merchants.set(s.merchantId, await this.store.getMerchant(s.merchantId));
      const m = merchants.get(s.merchantId);
      if (!m) continue;
      // Fresh addresses: any of them will do. A fixed address: only payments meant for the same one go together.
      const dest = m.settlementXpub && !s.away ? "fresh" : (s.payTo ?? m.settlement.address);
      const key = `${s.merchantId}|${s.vault ?? "-"}|${s.settlementToken.chain}|${s.settlementToken.address}|${dest}`;
      fresh.set(key, [...(fresh.get(key) ?? []), s]);
    }
    for (const s of formed.values()) {
      const f = s.forward as NonNullable<Session["forward"]>;
      await this.guard(() => this.sendBatch(f.plan as ForwardPlan, f.batch?.members ?? [s.id], f.batch?.id ?? s.id));
    }
    for (const group of fresh.values()) {
      if (!group.some((s) => (s.forward?.dueAt as Date) <= now)) continue;
      group.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      for (let i = 0; i < group.length; i += this.cfg.forwardBatchMax) {
        const part = group.slice(i, i + this.cfg.forwardBatchMax);
        await this.guard(() => this.formBatch(merchants.get(part[0]!.merchantId) as Merchant, part, now));
      }
    }
  }

  /** Another worker holding a session is not an error: the next tick picks it up. */
  private async guard(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      if (!(err instanceof EngineError && err.code === "BUSY")) throw err;
    }
  }

  private async formBatch(m: Merchant, group: Session[], now: Date): Promise<void> {
    const first = group[0] as Session;
    const parts = group.map((s) => this.payoutSplit(s, s.conversion?.realizedOut as bigint));
    const total = group.reduce((sum, s) => sum + (s.conversion?.realizedOut as bigint), 0n);
    const id = this.ports.random.id("fwd");
    let plan: ForwardPlan;
    try {
      // Test mode never waits on a new payout address, whichever way the project was added and whenever.
      const unheld = this.cfg.sandbox && !this.cfg.livemode ? { confirmedAt: new Date(0) } : {};
      plan = planForward(id, { ...(first.away?.payout ?? m.settlement), address: first.payTo ?? m.settlement.address, ...unheld }, total, this.cfg.feeBps, now);
    } catch (err) {
      const note = err instanceof SettlementError && (err.code === "ADDRESS_LOCKED" || err.code === "TEST_TRANSFER_NEEDED") ? `forward waiting: ${err.code}` : `forward not planned: ${err instanceof Error ? err.message : String(err)}`;
      for (const s of group) await this.mutate(s.id, (x) => noteOnce(x, note));
      return;
    }
    plan.merchantAmount = parts.reduce((a, p) => a + p.merchant, 0n);
    plan.feeAmount = parts.reduce((a, p) => a + p.fee, 0n);
    const w = this.wallet(plan.chain, first.vault);
    if (!w) {
      for (const s of group) await this.mutate(s.id, (x) => noteOnce(x, `forward waiting: no wallet on ${plan.chain}`));
      return;
    }
    plan.from = w.address;
    if (w.vault !== undefined) plan.vault = w.vault;
    const members = group.map((s) => s.id);
    // Every payment records the batch before anything is sent, so a restart sends exactly this batch again.
    for (const [i, s] of group.entries()) {
      const share = parts[i] as { merchant: bigint; fee: bigint };
      await this.mutate(s.id, (x) => {
        if (x.state !== "forwarding" || !x.forward || x.forward.plan) return false;
        x.forward.plan = plan;
        x.forward.batch = { id, members, share: share.merchant, fee: share.fee };
        return true;
      });
    }
    await this.sendBatch(plan, members, id);
  }

  /**
   * Sends a batch once every payment in it carries it. A payment that belongs
   * to a different batch means two workers raced: this batch is released
   * unsent and its payments are batched again on the next tick.
   */
  private async sendBatch(plan: ForwardPlan, members: string[], batchId: string): Promise<void> {
    const key = plan.idempotencyKey;
    let conflict = false;
    for (const id of members) {
      const x = (await this.store.getSession(id))?.value;
      const k = x?.forward?.plan?.idempotencyKey;
      if (k === key) continue;
      if (!x || k !== undefined || x.state !== "forwarding" || x.conversion?.realizedOut === undefined) {
        conflict = true;
        continue;
      }
      // Recorded before a restart cut the batch short: finish recording it.
      const share = this.payoutSplit(x, x.conversion.realizedOut);
      await this.mutate(id, (y) => {
        if (y.state !== "forwarding" || !y.forward || y.forward.plan) return false;
        y.forward.plan = plan;
        y.forward.batch = { id: batchId, members, share: share.merchant, fee: share.fee };
        return true;
      });
      const again = (await this.store.getSession(id))?.value;
      if (again?.forward?.plan?.idempotencyKey !== key) conflict = true;
    }
    if (conflict || members.length === 0) {
      for (const id of members)
        await this.mutate(id, (y) => {
          if (!y.forward || y.forward.plan?.idempotencyKey !== key || y.forward.hashes.length > 0) return false;
          delete y.forward.plan;
          delete y.forward.batch;
          noteOnce(y, "forward batch released after a conflict; batching again");
          return true;
        });
      return;
    }
    let txHash: string;
    try {
      txHash = (await this.ports.signer.forward(plan)).txHash;
    } catch (err) {
      for (const id of members)
        await this.mutate(id, (y) => {
          if (!y.forward || y.forward.plan?.idempotencyKey !== key || y.forward.hashes.length > 0) return false;
          this.signerFailure(y, y.forward, err);
          return true;
        });
      return;
    }
    for (const id of members)
      await this.mutate(id, (y) => {
        if (!y.forward || y.forward.plan?.idempotencyKey !== key || y.forward.hashes.includes(txHash)) return false;
        y.forward.hashes.push(txHash);
        return true;
      });
  }

  private signerFailure(s: Session, rec: { attempts: number }, err: unknown): void {
    // The signer said "not yet" (a person must approve, or a fee top-up is in flight): wait, don't count it.
    if (isSignerPending(err)) {
      noteOnce(s, err.message);
      return;
    }
    rec.attempts++;
    s.notes.push(`signer refused or failed: ${err instanceof Error ? err.message : String(err)}`);
    if (rec.attempts >= this.cfg.maxSignerAttempts) this.apply(s, "pipeline_failed");
  }

  /* ---------- state and events ---------- */

  /** Applies an event if the state machine allows it. True when the state changed. */
  private apply(s: Session, event: SessionEvent): boolean {
    if (!canTransition(s.state, event)) return false;
    const to = transition(s.state, event);
    if (to === s.state && event !== "quote_issued") return false;
    s.state = to;
    s.history.push({ at: this.ports.clock.now(), event, state: to });
    return true;
  }

  /**
   * The checkout's one-time forwarder, when it has one: everything the merchant needs to call the factory
   * themselves, for example to take back a coin that was sent there by mistake. Only the merchant's own
   * payout address can receive anything from it.
   */
  forwarderOf(s: Session): { chain: ChainId; address: string | null; factory: string | null; ref: string; payout_address: string; token: string } | null {
    const t = s.tunnel;
    // An address the signer pays from is no contract: there is nothing for the merchant to call.
    if (!t || paysDirect(t.chain)) return null;
    return { chain: t.chain, address: this.ports.tunnel?.address(t.chain, t.intent) ?? null, factory: this.ports.tunnel?.factory?.(t.chain) ?? null, ref: t.intent.ref, payout_address: t.intent.merchant, token: t.intent.token };
  }

  private emit(s: Session, type: WebhookEventType, data: Record<string, unknown>): void {
    const now = this.ports.clock.now();
    const event: WebhookEvent = {
      id: this.ports.random.id("evt"),
      type,
      created: Math.floor(now.getTime() / 1000),
      livemode: this.cfg.livemode,
      data: { session_id: s.id, reference: s.reference, amount_cents: s.amountCents, ...(s.baseCents !== undefined ? { price_cents: s.baseCents, customer_fee_cents: s.amountCents - s.baseCents } : {}), ...(s.linkId ? { payment_link_id: s.linkId } : {}), ...(s.tunnel ? { forwarder: this.forwarderOf(s) } : {}), ...data },
    };
    const out = this.pending.get(s);
    if (!out) throw new Error("events can only be raised while a session is being changed");
    out.push({ id: event.id, merchantId: s.merchantId, event, attempts: 0, nextAt: now, status: "pending" });
    // The payment is final: the customer's receipt goes out with the merchant's webhook.
    if (type === "checkout.session.completed") this.queueReceipt(s);
  }

  private async deliverWebhooks(): Promise<void> {
    const now = this.ports.clock.now();
    for (const o of await this.store.claimOutbox(now, 200, 60_000)) {
      if (o.receipt) {
        await this.deliverReceipt(o, now);
        continue;
      }
      const m = await this.store.getMerchant(o.merchantId);
      if (!m) continue;
      // No server to tell: nothing is owed, so nothing is retried and nobody is warned.
      if (!m.webhookUrl) {
        o.status = "skipped";
        await this.store.updateOutbox(o);
        continue;
      }
      if (m.webhookEvents && !o.manual && !m.webhookEvents.includes(o.event.type) && o.event.type !== "webhook.test") {
        o.status = "skipped";
        await this.store.updateOutbox(o);
        continue;
      }
      const sent = await this.postWebhook(m, o.event, now);
      const status = sent.status;
      if (sent.error) o.lastError = sent.error;
      o.attempts++;
      if (isDelivered(status)) {
        o.status = "delivered";
        delete o.lastError;
      } else {
        const next = nextWebhookAttempt(o.attempts, now, this.ports.random.float());
        if (next) o.nextAt = next;
        else {
          o.status = "dead";
          this.cfg.onWebhookGaveUp?.(o.merchantId, o.event.type);
        }
      }
      await this.store.updateOutbox(o);
    }
  }

  /** One signed delivery to the project's webhook address, with every check a real event gets. */
  private async postWebhook(m: Merchant, event: WebhookEvent, now: Date): Promise<{ status: number; error: string | null }> {
    const check = checkWebhookUrl(m.webhookUrl, !this.cfg.livemode);
    if (!check.ok) return { status: 0, error: `url refused: ${check.reason}` };
    let ips: string[] = [];
    try {
      ips = await this.ports.resolver.resolve(check.url.hostname);
    } catch {
      ips = [];
    }
    if (!allPublic(ips)) return { status: 0, error: "host resolves to a private or no address; not sent" };
    const body = JSON.stringify(event);
    const headers = {
      "content-type": "application/json",
      "user-agent": "Recievr-Webhooks/1",
      "recievr-signature": webhookSignature(m, body, now),
      "recievr-event-id": event.id,
    };
    const status = await this.ports.webhooks.post(check.url, ips[0] as string, headers, body).catch(() => 0);
    return { status, error: isDelivered(status) ? null : `status ${status}` };
  }

  /**
   * Sends one signed `webhook.test` event now, so a developer can check their endpoint and its signature check
   * before any payment. It isn't queued or retried and carries no payment, so nothing can be fulfilled from it.
   */
  async sendTestWebhook(merchantId: string): Promise<WebhookTestResult> {
    const m = await this.merchant(merchantId);
    const now = this.ports.clock.now();
    const event: WebhookEvent = { id: this.ports.random.id("evt"), type: "webhook.test", created: Math.floor(now.getTime() / 1000), livemode: this.cfg.livemode, data: { project_id: m.id, message: "This is a test from your Recievr dashboard. No payment is attached." } };
    const started = Date.now();
    const r = await this.postWebhook(m, event, now);
    if (isDelivered(r.status)) {
      // Read again so a change made while the test was on its way isn't overwritten, and only mark the address that was tested.
      const fresh = await this.merchant(merchantId);
      if (fresh.webhookUrl === m.webhookUrl) await this.save(fresh, { ...fresh, webhookCheckedAt: now });
    }
    return { delivered: isDelivered(r.status), status: r.status, error: r.error, eventId: event.id, ms: Date.now() - started };
  }

  /** Events for a merchant, newest last. For the merchant dashboard and tests. */
  async webhookLog(merchantId: string): Promise<Outbox[]> {
    return (await this.store.outboxFor(merchantId)).filter((o) => !o.receipt);
  }

  /** Origins a session's merchant registered: the only pages allowed to embed its checkout. */
  async embedOrigins(sessionId: string): Promise<string[]> {
    if (typeof sessionId !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(sessionId)) return [];
    const st = await this.store.getSession(sessionId);
    const m = st ? await this.store.getMerchant(st.value.merchantId) : null;
    return m?.allowedOrigins ?? [];
  }

  async session(id: string): Promise<Session | undefined> {
    return (await this.store.getSession(id))?.value;
  }
}

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function normalizeKey(chainId: ChainId, address: string): string {
  const fam = CHAINS[chainId].family;
  return fam === "evm" || (fam === "utxo" && /^(bc|ltc)1/i.test(address)) ? address.toLowerCase() : address;
}

function upsert<T extends { txHash: string; logIndex: number }>(list: T[], item: T): void {
  const i = list.findIndex((x) => x.txHash.toLowerCase() === item.txHash.toLowerCase() && x.logIndex === item.logIndex);
  if (i >= 0) list[i] = item;
  else list.push(item);
}

function noteOnce(s: Session, note: string): void {
  if (!s.notes.includes(note)) s.notes.push(note);
}

function firstCountedTx(deposits: DepositTransfer[]): string | undefined {
  return deposits.filter((d) => d.canonical && d.succeeded).sort((a, b) => b.depth - a.depth)[0]?.txHash;
}

/** Amount of the quoted token that counted toward the payment, to hand to the conversion. */
function countedAmount(s: Session, q: SessionQuote, r: DepositEvaluation): bigint {
  const excluded = new Set([...r.held, ...r.unsupported, ...r.unpriced, ...r.rejected.map((x) => x.transfer)].map((t) => `${t.txHash}:${t.logIndex}`));
  let sum = 0n;
  const seen = new Set<string>();
  for (const d of s.deposits) {
    const k = `${d.txHash}:${d.logIndex}`;
    if (seen.has(k) || excluded.has(k) || !d.canonical || !d.succeeded || d.depth < r.requiredConfirmations) continue;
    if (!sameAddress(q.token.chain, d.token, q.token.address) && !(q.token.address === NATIVE && d.token === NATIVE)) continue;
    seen.add(k);
    sum += d.amount;
  }
  return sum;
}

/** Cents refunded so far; with `waiting`, refunds not yet sent count too. */
/** What can still go back: everything the customer really paid, so an overpayment can be returned too. */
export const refundableCents = (s: Pick<Session, "refunds" | "amountCents" | "receivedCents" | "card" | "hold">): number => s.card?.paid ? 0 : Math.max(s.amountCents, s.receivedCents ?? 0) - refundedCents(s, true);
/** How long a buyer's delivery details are kept after they paid. */
export const DELIVERY_DAYS = 90;

export function refundedCents(s: Pick<Session, "refunds" | "card" | "hold">, waiting: boolean): number {
  return (s.card?.paid?.refundedCents ?? 0) + (s.hold?.facts?.returnedCents ?? 0) + (s.refunds ?? []).filter((r) => r.status === "confirmed" || (waiting && (r.status === "waiting" || r.status === "asking"))).reduce((a, r) => a + r.amountCents, 0);
}

/** Settlement coins are dollar stablecoins: one cent is 10^(decimals-2) units. */
function centsToUnits(cents: number, decimals: number): bigint {
  return decimals >= 2 ? BigInt(cents) * 10n ** BigInt(decimals - 2) : BigInt(Math.ceil(cents / 10 ** (2 - decimals)));
}

function cleanCustomer(c: unknown): SessionCustomer | undefined {
  if (!c || typeof c !== "object" || Array.isArray(c)) throw new EngineError("INVALID_REQUEST", "customer must be an object with id, email or name");
  const { id, email, name } = c as Record<string, unknown>;
  const out: SessionCustomer = {};
  if (id !== undefined) {
    if (typeof id !== "string" || !/^[A-Za-z0-9_.:@-]{1,64}$/.test(id)) throw new EngineError("INVALID_REQUEST", "customer.id is 1 to 64 letters, digits or _ . : @ -");
    out.id = id;
  }
  if (email !== undefined) {
    if (typeof email !== "string" || !isEmail(email.trim())) throw new EngineError("INVALID_REQUEST", "customer.email doesn't look like an email address");
    out.email = email.trim().toLowerCase();
  }
  if (name !== undefined) {
    if (typeof name !== "string") throw new EngineError("INVALID_REQUEST", "customer.name is text");
    const n = cleanText(name, 100);
    if (n) out.name = n;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Every event type a project can turn on or off. The dashboard's test ping is always sent. */
export const SUBSCRIBABLE_EVENTS: readonly WebhookEventType[] = [
  "checkout.session.completed",
  "checkout.session.refunded",
  "checkout.session.payment_detected",
  "checkout.session.underpaid",
  "checkout.session.expired",
  "checkout.session.held",
  "checkout.session.refund_due",
  "checkout.session.disputed",
  "checkout.session.protected",
  "checkout.session.issue_reported",
  "payout.settled",
  "payout.sent",
  "payout.failed",
  "balance.credited",
  "project.payout_address_changed",
  "project.payout_destination_added",
  "project.api_key_created",
  "project.api_key_revoked",
  "billing.invoice_sent",
  "billing.invoice_paid",
  "billing.invoice_overdue",
];

/** Signs with the newest secret, and with the one before it for a day after a change. */
export const WEBHOOK_SECRET_OVERLAP_MS = 24 * 3_600_000;
function webhookSignature(m: Merchant, body: string, now: Date): string {
  const t = Math.floor(now.getTime() / 1000);
  const first = signWebhook(m.webhookSecrets[0] as string, body, t);
  const old = m.webhookSecrets[1];
  if (!old || !m.webhookSecretChangedAt || now.getTime() - new Date(m.webhookSecretChangedAt).getTime() > WEBHOOK_SECRET_OVERLAP_MS) return first;
  return `${first},v1=${signWebhook(old, body, t).split(",v1=")[1]}`;
}

function planEvent(plan: BillingPlan, inv: PlanInvoice): Record<string, unknown> {
  return { plan_id: plan.id, invoice_number: inv.number, payment_link_id: inv.linkId, amount_cents: plan.amountCents, issued_at: inv.issuedAt.toISOString(), due_at: inv.dueAt.toISOString() };
}
/** The shape of a real event of each type, with made-up values that can't match a real order. */
function sampleData(type: WebhookEventType): Record<string, unknown> {
  const session = { session_id: "sample_sess_0001", reference: "sample-order-0001", amount_cents: 4900 };
  const tx = "0x" + "0".repeat(64);
  switch (type) {
    case "checkout.session.completed":
      return { ...session, mode: "deposit", tx_hash: tx, received_cents: 4900, overpaid_cents: 0 };
    case "checkout.session.payment_detected":
      return { ...session, mode: "deposit", confirmations_needed: 12 };
    case "checkout.session.underpaid":
      return { ...session, received_cents: 4000, shortfall_cents: 900 };
    case "checkout.session.expired":
      return session;
    case "checkout.session.held":
      return { ...session, reason: "screening" };
    case "checkout.session.refund_due":
      return { ...session, tx_hash: tx, reason: "duplicate_payment" };
    case "checkout.session.protected":
      return { ...session, mode: "protected", send_by: new Date(7 * 86_400_000).toISOString() };
    case "checkout.session.disputed":
      return { ...session, mode: "card", card_payment: "sample_card_0001" };
    case "checkout.session.refunded":
      return { ...session, refund_id: "sample_rfd_0001", refund_cents: 4900, refunded_cents: 4900, chain: "base", symbol: "USDC", to: "0x" + "0".repeat(40), tx_hash: tx };
    case "checkout.session.issue_reported":
      return { ...session, report_id: "sample_rep_0001", category: "paid_not_confirmed", outcome: "escalated" };
    case "payout.settled":
      return { ...session, chain: "base", to: "0x" + "0".repeat(40), amount: "4851000", fee: "49000", tx_hash: tx };
    case "payout.sent":
      return { payout_id: "sample_po_0001", chain: "base", to: "0x" + "0".repeat(40), amount: "100000000", symbol: "USDC", tx_hash: tx, reference: "sample-payout-0001" };
    case "payout.failed":
      return { payout_id: "sample_po_0001", reason: "the payout could not be sent; the amount is back in your balance", reference: "sample-payout-0001" };
    case "balance.credited":
      return { chain: "base", symbol: "USDC", amount: "100000000", tx_hash: tx };
    case "project.payout_address_changed":
      return { chain: "base", previous_address: "0x" + "0".repeat(40), new_address: "0x" + "1".repeat(40), usable_from: new Date(0).toISOString() };
    case "project.payout_destination_added":
      return { destination_id: "sample_dest_0001", chain: "base", symbol: "USDC", address: "0x" + "0".repeat(40), label: "Sample", usable_from: new Date(0).toISOString() };
    case "project.api_key_created":
      return { key_id: "sample000001", label: "Sample key", scopes: ["sessions:read"] };
    case "project.api_key_revoked":
      return { key_id: "sample000001", label: "Sample key" };
    case "billing.invoice_sent":
    case "billing.invoice_paid":
    case "billing.invoice_overdue":
      return { plan_id: "sample_plan_0001", invoice_number: 3, payment_link_id: "sample_plink_0001", amount_cents: 4900, issued_at: new Date(0).toISOString(), due_at: new Date(7 * 86_400_000).toISOString() };
    default:
      return {};
  }
}
