/** Which payment partner a customer is offered, and at what price. */
export type Country = {
  code: string;
  currency: string;
  /** Off until a person turns it on: each country needs its own legal answer first. */
  open: boolean;
  /** Minutes the customer has to send the money. */
  payMinutes: number;
  /** The most one order can be, in cents. */
  maxCents: number;
  /** The customer's identity must be checked before they're shown an account. */
  needsId: boolean;
  /** How far above the market rate a partner may charge. */
  maxSpreadBps: number;
  /** The transfers a customer may use here: only ones that can't be reversed. */
  methods: string[];
  /** Many people here have a single name. */
  oneName?: boolean;
};
export type Account = { method: string; bank: string; number: string; holder: string };
export type Partner = {
  id: string;
  /** The wallet whose dollars are locked in the contract. */
  wallet: string;
  name: string;
  country: string;
  accounts: Account[];
  /** Local money for one dollar, in ten-thousandths of the currency's smallest unit, so euros and yen stay exact. */
  rate: number;
  rateAt: Date;
  seenAt: Date;
  /** paused by the partner or by us; removed never comes back. */
  status: "active" | "paused" | "removed";
  /** done: paid out. missed: accepted but never confirmed a real payment in time. lost: decided against them. */
  done: number;
  missed: number;
  lost: number;
  /** Typical seconds from the customer paying to the shop being paid. */
  seconds: number;
  /** Accounts and wallets that belong to the same person, so nobody serves their own order. */
  same?: string[];
  /** A hash of the key their app signs in with. Gone: the app is signed out. */
  keyHash?: string;
  /** When they accepted, in their app, that a bank can take a transfer back after a fraud report. No orders before. */
  agreedAt?: Date;
  /** The most one order can be, set by us. Never raises what their record allows. */
  limitCents?: number;
};

/** A rate counts ten-thousandths of a cent, penny, paisa or yen. */
export const RATE_SCALE = 10_000n;
export const ONLINE_MS = 60_000;
const RATE_MS = 10 * 60_000;
/** Better than the market by more than this is a mistake or a trap. */
const TOO_GOOD_BPS = 300;
/** What a partner may take per order until they have a record. */
export function trustCents(p: Pick<Partner, "done" | "lost">): number {
  if (p.lost > 0) return 5_000;
  return p.done < 20 ? 5_000 : p.done < 100 ? 25_000 : 200_000;
}

export const localAmount = (units: bigint, decimals: number, rate: number): bigint => {
  const one = 10n ** BigInt(decimals) * RATE_SCALE;
  return (units * BigInt(rate) + one - 1n) / one;
};

/** Price first, made worse by a poor record: what an order really costs once slowness and failures are counted. */
export function cost(p: Partner): number {
  const all = p.done + p.missed + p.lost;
  const record = all < 20 ? 50 : 0;
  const failures = all ? Math.round((1000 * p.missed + 5000 * p.lost) / all) : 0;
  const slow = Math.min(100, Math.floor(p.seconds / 60) * 10);
  return p.rate * (10_000 + record + Math.min(1000, failures) + slow);
}

/** Where the customer sends it: the partner's first account of a kind allowed here. */
export const accountFor = (p: Partner, c: Country): Account | undefined => p.accounts.find((a) => c.methods.includes(a.method));

export function candidates(all: Partner[], x: { country: Country; cents: number; market: number | null; now: Date; notWallets: string[]; busyAmounts: (partnerId: string) => bigint[]; units: bigint; decimals: number }): Partner[] {
  // No market price from independent sources, no offer: a rate can't be judged fair against nothing.
  if (x.market === null || x.market <= 0) return [];
  const avoid = new Set(x.notWallets.map((w) => w.toLowerCase()));
  return all
    .filter((p) => p.status === "active" && p.agreedAt !== undefined && p.country === x.country.code && accountFor(p, x.country) !== undefined)
    .filter((p) => x.now.getTime() - p.seenAt.getTime() <= ONLINE_MS && x.now.getTime() - p.rateAt.getTime() <= RATE_MS)
    .filter((p) => Number.isSafeInteger(p.rate) && p.rate * 10_000 <= (x.market as number) * (10_000 + x.country.maxSpreadBps) && p.rate * 10_000 >= (x.market as number) * (10_000 - TOO_GOOD_BPS))
    .filter((p) => x.cents <= Math.min(trustCents(p), x.country.maxCents, p.limitCents ?? Infinity))
    .filter((p) => ![p.wallet, ...(p.same ?? [])].some((w) => avoid.has(w.toLowerCase())))
    // Two open orders for the same sum at one account can't be told apart if the bank drops the code.
    .filter((p) => !x.busyAmounts(p.id).includes(localAmount(x.units, x.decimals, p.rate)))
    .sort((a, b) => cost(a) - cost(b) || (a.id < b.id ? -1 : 1));
}
