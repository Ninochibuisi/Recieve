/**
 * What the checkout page needs from the Recievr API. The page holds no
 * secrets: it knows only its session's client token, and every amount it
 * shows comes from the server.
 */
import type { ChainId } from "@recievr/core/catalog";
import type { Eip1193Provider } from "./wallet/wallet";

export type Mode = "wallet" | "deposit";

export type Network = {
  id: ChainId;
  name: string;
  walletMode: boolean;
  /** What sending here usually costs the customer. */
  fee: "low" | "medium" | "high";
  /** Typical time to confirm a payment of this size. */
  etaSeconds: number;
};

export type PayOption = {
  id: string;
  chain: ChainId;
  chainName: string;
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  stable: boolean;
  popular: boolean;
  modes: Mode[];
};

export type SessionView = {
  id: string;
  merchantName: string;
  /** Verified domain, shown so the customer can see exactly who they pay. */
  merchantDomain: string;
  reference: string;
  amountCents: number;
  /** Part of the amount that is the service fee, when the shop passes it on. */
  feeCents?: number;
  settlement: { symbol: string; chainName: string };
  networks: Network[];
  options: PayOption[];
  /** The shop's website, when it has one. */
  returnUrl?: string;
  /** Recievr's site with this shop's referral code; the footer mark links to it. */
  poweredBy?: string;
  /** Show a quiet line on the receipt inviting the customer to take crypto payments too. */
  receiptInvite?: boolean;
  /** A test checkout: payments are made up and no real money can be sent to it. */
  testMode?: boolean;
  /** This checkout can email a receipt, on the customer's agreement to `consent`, shown word for word. */
  receipts?: { consent: string; requested?: ReceiptStatus };
  /** A payment this size asks for the customer's name and country before a token is picked. */
  payerDetails?: "needed" | "given";
  /** Reference rates for an approximate local price. For reading only: the dollar amount is what is paid. */
  localRates?: { asOf: string; perUsd: Record<string, number> };
  /** The shop's accent colour, as #rrggbb. */
  brandColor?: string;
  /** The shop's own logo, on this same server. */
  merchantLogo?: string;
  /** This checkout can be paid from a bank account in these countries. `open`: one is already under way. */
  localMoney?: { countries: { code: string; currency: string; methods: string[] }[]; open: boolean };
  /** This checkout can be paid by card, on the provider's own page. `amountCents` can be less than the coin price: we take no fee on cards. */
  card?: { wallets: string[]; amountCents: number; state: "none" | "open" | "paid" };
  /** The buyer's money can wait until the order arrives: the offer, or where a payment already made stands. */
  protect?: { offer?: { option: string; sendDays: number; checkDays: number }; view?: HoldView };
  /** Where the customer left off, when they come back to a page they had open. */
  resume?: { progress: Progress; quote?: QuoteView };
};

/** Where the customer's receipt goes (masked) and how far it got. */
export type ReceiptStatus = { to: string; status: "waiting" | "queued" | "sent" | "failed" };

export type QuoteView = {
  id: string;
  option: PayOption;
  mode: Mode;
  /** Base units, as a string: bigint does not cross JSON. */
  payAmount: string;
  /** Price of one whole token in micro-dollars, for the rate line. */
  unitPriceMicroUsd: string;
  direct: boolean;
  bufferBps: number;
  expiresAt: number;
  /** Deposit mode only. */
  depositAddress?: string;
  /** Wallet link for the QR code; null on networks without a standard. */
  uri?: string | null;
  /** When this address stops being offered (epoch ms). It belongs to this checkout only. */
  addressExpiresAt?: number | null;
};

/** `paidOn`: the customer sent it on another network than the one shown, and it was matched there. */
export type Progress = { paidOn?: { chain: ChainId; chainName: string; symbol: string } } & (
  | { step: "awaiting" }
  | { step: "signing" }
  | { step: "detected"; at: number }
  | { step: "confirming"; have: number; need: number; etaSeconds: number; detectedAt: number }
  | { step: "completed"; txHash: string; paidAt: number; detectedAt: number }
  | { step: "review" }
  | { step: "expired" }
  | {
      step: "underpaid";
      receivedCents: number;
      missingCents: number;
      /** Where to send the rest, when the order can still be finished. */
      topUp?: { address: string; symbol: string; chainName: string };
    });

export type ReportCategory = "not_showing" | "wrong_amount" | "wrong_coin" | "other";
export type ReportInput = { category: ReportCategory; txHash?: string; chain?: ChainId; message?: string; contact?: string; askPerson?: boolean };
export type ReportOutcome = "complete" | "found" | "already_seen" | "not_yet_visible" | "not_to_this_order" | "wrong_coin" | "wrong_network" | "status" | "needs_person";
export type ReportAnswer = { id: string; outcome: ReportOutcome; escalated: boolean; title: string; body: string };

export type TokenCheck = { ok: true; option: PayOption } | { ok: false; message: string };

/** A payment from a bank account. Amounts are in the currency's smallest unit. */
export type LocalView = {
  step: "finding" | "pay" | "checking" | "help" | "try_again" | "paid" | "ended";
  currency: string;
  amount: string;
  pay_by: string;
  /** Only once the shop's money is locked. */
  pay_to?: { method: string; bank: string; number: string; holder: string; code: string };
};
export interface LocalApi {
  price(country: string): Promise<{ currency: string; amount: string } | null>;
  /** Whether we know who is paying. Never why not. */
  person(): Promise<"needed" | "waiting" | "no" | "yes">;
  prove(): Promise<{ url: string }>;
  start(country: string, agreed: string): Promise<LocalView>;
  status(): Promise<LocalView>;
  sent(): Promise<LocalView>;
  /** The checkout's own word that the shop has been paid. Null until then. */
  finished(): Promise<{ txHash: string; paidAt: number } | null>;
}

/** A protected payment. Every step is the contract's own word. */
export type HoldView = {
  stage: "waiting" | "held" | "sent" | "disputed" | "paid" | "returned";
  /** The wallet that paid. Only it can say the order arrived, or didn't. */
  payer: string;
  sendBy: string;
  objectBy: string | null;
  checkDays: number;
  canObject: boolean;
  tracking: string | null;
  notes: { from: "buyer" | "shop"; text: string; at: string }[];
  returnedCents: number;
  txHash: string | null;
};
export interface HoldApi {
  /** Asks the buyer's wallet to pay into the contract. */
  pay(wallet: { provider: Eip1193Provider; account: string }, email: string, onStage: (stage: "approving" | "sent") => void): Promise<void>;
  status(): Promise<HoldView | null>;
  press(wallet: { provider: Eip1193Provider; account: string }, what: "accept" | "dispute"): Promise<void>;
  say(text: string): Promise<HoldView | null>;
}

export interface CardApi {
  /** The page to type the card on. Asked again, the same page. */
  start(): Promise<{ url: string }>;
  status(): Promise<"none" | "open" | "paid">;
  /** Closes that page so another way can be used. Rejects while it might still be paid. */
  leave(): Promise<"free" | "paid">;
  finished(): Promise<{ paidAt: number } | null>;
}

export interface CheckoutApi {
  /** Protected payments, where the session offers them. */
  hold?: HoldApi;
  /** Paying by card, where the session offers it. */
  card?: CardApi;
  /** Paying from a bank account, where the session offers it. */
  local?: LocalApi;
  session(): Promise<SessionView>;
  quote(optionId: string, mode: Mode): Promise<QuoteView>;
  /**
   * Wallet mode: builds the router payment for this quote and asks the
   * customer's own wallet to send it. Rejects with the wallet's error (code
   * 4001 when the customer declines). Returns the transaction hash.
   */
  payFromWallet(quoteId: string, wallet: { provider: Eip1193Provider; account: string }, onStage: (stage: "approving" | "sent") => void): Promise<string>;
  /** Pushes progress until the session ends. Returns an unsubscribe. */
  watch(quoteId: string, onProgress: (p: Progress) => void): () => void;
  /** The customer reports a problem; the server checks the chain and answers in plain words. */
  report(input: ReportInput): Promise<ReportAnswer>;
  /** Asks for an emailed receipt. `consent` must be true: the customer ticked the box. */
  emailReceipt(email: string, consent: true): Promise<ReceiptStatus>;
  /** The customer's name and country, for payments of $1,000 or more. */
  setPayer(name: string, country: string): Promise<void>;
  /** One rating, after paying. */
  feedback(rating: number, comment?: string): Promise<void>;
  /** A link anyone can open to check this payment is real. */
  proof(): Promise<{ url: string }>;
  /** Wallet mode: any token, by contract address. */
  checkToken(chain: ChainId, address: string): Promise<TokenCheck>;
}
