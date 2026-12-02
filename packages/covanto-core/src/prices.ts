/**
 * Market prices from several independent sources, combined so that one
 * wrong, stale or manipulated source can't set the price a customer pays.
 *
 * Prices are integer micro-dollars per whole token (1 USD = 1_000_000).
 */

export type PricePoint = { source: string; microUsd: bigint; at: Date };

export type PriceRules = {
  /** Ignore points older than this. */
  maxAgeMs: number;
  /** Distinct fresh sources needed. */
  minSources: number;
  /** Refuse to price if the highest and lowest fresh points differ by more than this. */
  maxSpreadBps: number;
};

export const DEFAULT_PRICE_RULES: PriceRules = Object.freeze({ maxAgeMs: 60_000, minSources: 2, maxSpreadBps: 150 });

export type PriceResult =
  | { ok: true; microUsd: bigint; sources: number; spreadBps: number }
  | { ok: false; reason: "not_enough_sources" | "sources_disagree" | "invalid_price" };

/** Median of the freshest point per source, refused when sources disagree too much. */
export function aggregatePrice(points: readonly PricePoint[], now: Date, rules: PriceRules = DEFAULT_PRICE_RULES): PriceResult {
  const latest = new Map<string, PricePoint>();
  for (const p of points) {
    if (p.microUsd <= 0n) return { ok: false, reason: "invalid_price" };
    const age = now.getTime() - p.at.getTime();
    if (age < -5_000 || age > rules.maxAgeMs) continue; // stale, or from the future
    const prev = latest.get(p.source);
    if (!prev || prev.at < p.at) latest.set(p.source, p);
  }
  const vals = [...latest.values()].map((p) => p.microUsd).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (vals.length < rules.minSources) return { ok: false, reason: "not_enough_sources" };
  const lo = vals[0] as bigint;
  const hi = vals[vals.length - 1] as bigint;
  const spreadBps = Number(((hi - lo) * 10_000n) / lo);
  if (spreadBps > rules.maxSpreadBps) return { ok: false, reason: "sources_disagree" };
  const mid = vals.length >> 1;
  const median = vals.length % 2 ? (vals[mid] as bigint) : ((vals[mid - 1] as bigint) + (vals[mid] as bigint)) / 2n;
  return { ok: true, microUsd: median, sources: vals.length, spreadBps };
}

/** Distance of a stablecoin from $1.00, in basis points (positive above). */
export function parityDeviationBps(microUsd: bigint): number {
  return Number(((microUsd - 1_000_000n) * 10_000n) / 1_000_000n);
}
