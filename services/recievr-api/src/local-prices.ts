/**
 * Approximate local prices, for reading only. Nothing here is ever used to charge, quote or settle:
 * the checkout shows "about €114" beside the dollar price and the customer still pays the dollar price.
 *
 * Source: the European Central Bank's daily reference rates. Free to reuse when the source is named,
 * published once each working day, and meant for information, which is all this is.
 */
export type LocalRates = { /** The day the bank set the rates, YYYY-MM-DD. */ asOf: string; perUsd: Record<string, number> };

export const ECB_DAILY = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml";

/** Easter is the longest gap the bank leaves: Thursday's rates stand until Tuesday afternoon. Older than this, show nothing. */
export const MAX_RATE_AGE_MS = 6 * 86_400_000;

/** The West African CFA franc is fixed to the euro at this rate by treaty, so it needs no rate of its own. */
const XOF_PER_EUR = 655.957;

/** Left out on purpose: places where the law restricts pricing or paying in crypto. Add one only on a lawyer's word. */
const LEFT_OUT = new Set(["CNY", "IDR", "TRY"]);

/** Reads the bank's file. Returns null for anything that isn't plainly it. */
export function parseEcb(xml: string): LocalRates | null {
  const asOf = /<Cube\s+time=['"](\d{4}-\d{2}-\d{2})['"]/.exec(xml)?.[1];
  if (!asOf || Number.isNaN(Date.parse(asOf))) return null;
  const perEur = new Map<string, number>([["EUR", 1], ["XOF", XOF_PER_EUR]]);
  for (const m of xml.matchAll(/<Cube\s+currency=['"]([A-Z]{3})['"]\s+rate=['"](\d{1,9}(?:\.\d{1,8})?)['"]/g)) {
    const rate = Number(m[2]);
    if (rate > 0) perEur.set(m[1] as string, rate);
  }
  const usd = perEur.get("USD");
  // A dollar outside this range, or a short list, means the file isn't what it should be.
  if (!usd || usd < 0.5 || usd > 2 || perEur.size < 15) return null;
  return { asOf, perUsd: Object.fromEntries([...perEur].filter(([c]) => c !== "USD" && !LEFT_OUT.has(c)).map(([c, r]) => [c, Number((r / usd).toPrecision(8))])) };
}

export class LocalPrices {
  private rates: LocalRates | null = null;
  constructor(
    private readonly read: () => Promise<string> = readEcb,
    private readonly now: () => number = Date.now,
  ) {}

  /** Keeps the last good rates when the bank can't be reached; `current` stops showing them once they are old. */
  async refresh(): Promise<boolean> {
    const next = await this.read().then(parseEcb).catch(() => null);
    if (!next || Date.parse(next.asOf) > this.now() + 86_400_000 || (this.rates && next.asOf < this.rates.asOf)) return false;
    this.rates = next;
    return true;
  }

  current(): LocalRates | null {
    return this.rates && this.now() - Date.parse(this.rates.asOf) <= MAX_RATE_AGE_MS ? this.rates : null;
  }
}

async function readEcb(): Promise<string> {
  const res = await fetch(ECB_DAILY, { redirect: "error", signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`rates answered ${res.status}`);
  const text = await res.text();
  if (text.length > 100_000) throw new Error("rates file is far larger than it should be");
  return text;
}
