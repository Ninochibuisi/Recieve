/**
 * Reconciliation: the books against themselves, and against the chain.
 *
 * Each run checks, in order:
 *  1. The ledger: its chain of hashes (and the last head copied off the
 *     machine), that every journal adds up to zero, that nothing owed went
 *     below zero, and that the balances cache matches the ledger exactly.
 *  2. The chain: at one settled block per network, what Recieve's own
 *     addresses (the hot wallet and every top-up address) hold of each token
 *     must cover what Recieve owes merchants in it. Those addresses can hold
 *     more (fees, payments on their way to merchants), never less.
 *
 * Any difference pauses all money going out (see Outflows) and says why. A
 * check that couldn't run (a node down, nodes disagreeing) is reported but
 * doesn't pause: it isn't evidence of a difference, and it is retried.
 */
import { findVerified, type ChainId } from "@recieve/core";
import { liabilities, type LedgerHead } from "./ledger.js";
import type { Outflows } from "./outflows.js";
import type { PayoutStore } from "./payouts.js";

export type HoldingsReader = (chain: ChainId, token: string, holders: string[]) => Promise<{ block: number; total: bigint }>;

export type ReconcileResult = {
  at: string;
  ok: boolean;
  /** Differences found. Any one pauses money going out. */
  problems: string[];
  /** Checks that couldn't run this time. */
  skipped: string[];
  checked: { chain: ChainId; token: string; symbol: string; block: number; held: string; owed: string }[];
  head: LedgerHead;
};

export class Reconciler {
  private last: ReconcileResult | null = null;

  constructor(
    private readonly deps: {
      store: PayoutStore;
      outflows: Outflows;
      hotWallets: Partial<Record<ChainId, string>>;
      holdings?: HoldingsReader;
      /** The newest ledger head kept off this machine, if any. */
      anchor?: () => Promise<LedgerHead | null>;
      now: () => Date;
    },
  ) {}

  latest(): ReconcileResult | null {
    return this.last;
  }

  async run(): Promise<ReconcileResult> {
    const problems: string[] = [];
    const skipped: string[] = [];
    const checked: ReconcileResult["checked"] = [];
    const anchor = (await this.deps.anchor?.().catch(() => null)) ?? undefined;
    problems.push(...(await this.deps.store.verifyLedger(anchor).catch((e: Error) => [`the ledger couldn't be read: ${e.message}`])));

    const owed = liabilities(await this.deps.store.allBalances());
    const topUps = await this.deps.store.topUpKeys();
    for (const [key, total] of owed) {
      if (total === 0n) continue;
      const [chain, token] = key.split(":") as [ChainId, string];
      const symbol = findVerified(chain, token)?.symbol ?? token;
      const holders = [this.deps.hotWallets[chain], ...topUps.filter((k) => k.startsWith(`${chain}:`)).map((k) => k.slice(chain.length + 1))].filter((x): x is string => !!x);
      if (!this.deps.holdings) {
        skipped.push(`${symbol} on ${chain}: no node to read holdings from`);
        continue;
      }
      try {
        const h = await this.deps.holdings(chain, token, holders);
        checked.push({ chain, token, symbol, block: h.block, held: h.total.toString(), owed: total.toString() });
        if (h.total < total) problems.push(`on ${chain} at block ${h.block}, Recieve holds ${h.total} of ${symbol} (base units) but owes merchants ${total}`);
      } catch (e) {
        skipped.push(`${symbol} on ${chain}: ${(e as Error).message}`);
      }
    }

    const result: ReconcileResult = { at: this.deps.now().toISOString(), ok: problems.length === 0, problems, skipped, checked, head: await this.deps.store.ledgerHead() };
    this.last = result;
    if (problems.length) await this.deps.outflows.pause(`reconciliation found ${problems.length === 1 ? "a difference" : `${problems.length} differences`}: ${problems.slice(0, 3).join("; ")}`, "reconciliation");
    return result;
  }
}
