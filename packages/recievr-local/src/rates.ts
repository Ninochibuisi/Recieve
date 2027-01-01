/**
 * What a dollar is worth in local money, from sources that don't copy each other. A partner's price is judged against
 * this, so a wrong rate would cheat a buyer or a partner: when the sources don't agree, there is no rate and no offer.
 */
import { RATE_SCALE } from "./match.js";

/** `per`: local money for one dollar, such as 5.49 for reais. `at`: when the source says it was true. */
export type RateSource = { name: string; read(currency: string): Promise<{ per: number; at: Date } | null> };

const MAX_AGE = 60 * 60_000;
const AGREE_BPS = 100;
const KEEP = 60_000;

/** Decimal places money is counted in: 2 for euros, 0 for yen. */
export const minorDigits = (currency: string): number => new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;

export class MarketRates {
  private readonly last = new Map<string, { at: number; rate: Promise<number | null> }>();
  constructor(
    private readonly sources: readonly RateSource[],
    private readonly now: () => Date = () => new Date(),
  ) {
    if (new Set(sources.map((s) => s.name)).size < 2) throw new Error("local payments need two different rate sources");
  }

  /** On the same scale as a partner's rate. Null: not enough sources agree, so nobody may be offered. */
  market(currency: string): Promise<number | null> {
    const t = this.now().getTime();
    const was = this.last.get(currency);
    if (was && t - was.at < KEEP && t >= was.at) return was.rate;
    const rate = this.ask(currency);
    this.last.set(currency, { at: t, rate });
    return rate;
  }

  private async ask(currency: string): Promise<number | null> {
    const answers = await Promise.all(this.sources.map((s) => s.read(currency).catch(() => null)));
    const t = this.now().getTime();
    const good = answers
      .filter((a) => a !== null && Number.isFinite(a.per) && a.per > 0 && t - a.at.getTime() <= MAX_AGE && a.at.getTime() <= t + 60_000)
      .map((a) => (a as { per: number }).per)
      .sort((x, y) => x - y);
    if (good.length < 2) return null;
    const middle = good.length % 2 ? (good[(good.length - 1) / 2] as number) : ((good[good.length / 2 - 1] as number) + (good[good.length / 2] as number)) / 2;
    // One bad source among three may be outvoted. Of two that differ, nobody can say which is right.
    const close = good.filter((x) => Math.abs(x - middle) * 10_000 <= middle * AGREE_BPS);
    if (close.length < 2 || close.length * 2 <= good.length) return null;
    const rate = Math.round(middle * 10 ** minorDigits(currency) * Number(RATE_SCALE));
    return Number.isSafeInteger(rate) && rate > 0 ? rate : null;
  }
}
