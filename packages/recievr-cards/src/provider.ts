/**
 * A company that takes cards, as we use it: it makes a page, and it answers what became of it.
 *
 * The buyer types their card on the provider's own page, in the business's own account there. We see an amount and an
 * outcome. Adding a provider means writing one of these; nothing else changes.
 */
export type CardAsk = {
  /** Our name for this try. The provider makes one page for it, however often it's asked. */
  id: string;
  amountCents: number;
  /** What the buyer sees on the page. */
  label: string;
  until: Date;
  returnTo: string;
  /** Where the provider may tell us to ask again. Nothing in that message is believed. */
  pingUrl?: string;
};

export type CardFacts = {
  /** dead: it can never be paid. Anything less certain is open. */
  state: "open" | "paid" | "dead";
  /** The name we gave the try, read back from the provider. */
  id: string;
  amountCents: number;
  currency: string;
  live: boolean;
  refundedCents: number;
  /** Taken back by the buyer's bank, or being argued about. */
  disputed: boolean;
};

export interface CardProvider {
  readonly id: string;
  /** Shown to the business, who has an account there. */
  readonly name: string;
  readonly wallets: readonly string[];
  /** What a key looks like, and whether it moves real money. Null: not a key we accept. */
  readKey(key: string): { live: boolean } | null;
  /** What the business should paste, in plain words. */
  readonly keyHelp: string;
  /** Proves the key can do what we need, and leaves nothing behind. Throws CardRefused with words for the business. */
  tryKey(key: string): Promise<void>;
  create(key: string, ask: CardAsk): Promise<{ ref: string; url: string }>;
  look(key: string, ref: string): Promise<CardFacts>;
  /** Shuts the page so nobody can pay on it, where the provider can. Answers what became of it either way. */
  close(key: string, ref: string): Promise<CardFacts>;
}

/** The provider said no, for certain: nothing was made. */
export class CardRefused extends Error {
  constructor(
    message: string,
    /** The key itself was turned away, so nothing will work until there's a new one. */
    readonly badKey = false,
  ) {
    super(message);
    this.name = "CardRefused";
  }
}
/** No answer, or one we can't read: it may or may not have happened. */
export class CardUnsure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CardUnsure";
  }
}

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; redirect: "error"; signal: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>;

const MAX_ANSWER = 300_000;

/** One call to a provider. Its errors never hold the key, the address asked or the answer's text. */
export async function ask(fetch: Fetch, name: string, url: string, init: { method: string; headers: Record<string, string>; body?: string }): Promise<Record<string, unknown>> {
  let status: number, text: string;
  try {
    const r = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(12_000) });
    [status, text] = [r.status, await r.text()];
  } catch {
    throw new CardUnsure(`${name} didn't answer`);
  }
  if (status === 401 || status === 403) throw new CardRefused(`${name} turned the key away`, true);
  // 409 and 429 mean "not now", not "no".
  if (status >= 400 && status < 500 && status !== 409 && status !== 429) throw new CardRefused(`${name} refused it (${status})`);
  if (status < 200 || status >= 300 || text.length > MAX_ANSWER) throw new CardUnsure(`${name} answered ${status}`);
  try {
    const v: unknown = JSON.parse(text);
    if (isRecord(v)) return v;
  } catch {
    // Said below.
  }
  throw new CardUnsure(`${name} gave an answer we can't read`);
}

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const record = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {});

/** A whole number of cents, or we stop: a wrong amount must never look like a right one. */
export function cents(v: unknown, name: string): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw new CardUnsure(`${name} gave an amount we can't read`);
  return v;
}

/** The provider's page for the buyer: on its own domain, over https. */
export function pageUrl(v: unknown, domain: string, name: string): string {
  const u = typeof v === "string" && URL.canParse(v) ? new URL(v) : null;
  if (!u || u.protocol !== "https:" || u.username || u.password || (u.hostname !== domain && !u.hostname.endsWith(`.${domain}`))) throw new CardUnsure(`${name} gave a page that isn't its own`);
  return u.href;
}
