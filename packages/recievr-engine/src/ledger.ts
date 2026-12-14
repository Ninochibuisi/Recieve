/**
 * The ledger: every movement of a merchant's money held by Recievr, written
 * once and never changed.
 *
 * - Double entry. A journal is two or more legs that add up to zero, so money
 *   is never created or lost on paper. A merchant's `available` and `reserved`
 *   are what Recievr owes them; `inbound` and `outbound` stand for the chain
 *   (money that came in, money that went out); `opening` carries balances that
 *   existed before the ledger did.
 * - Append only. The database refuses updates, deletes and truncation of
 *   ledger rows (a trigger), and the app's database role can only insert and
 *   read them. Corrections are new journals, never edits.
 * - Chained. Each row carries a keyed hash over the previous row's hash and its
 *   own contents. Changing, dropping or reordering any row breaks every hash
 *   after it, and without the key nobody can write a chain that checks out.
 * - Balances are a cache. They are updated in the same transaction as the
 *   journal and can always be rebuilt from the ledger; reconciliation compares
 *   the two and pauses money going out on any difference.
 */
import { createHmac } from "node:crypto";
import type { ChainId } from "@recievr/core";

export type LedgerAccount = "available" | "reserved" | "inbound" | "outbound" | "opening";
/** What Recievr owes the merchant: may never go below zero. */
export const OWED: readonly LedgerAccount[] = ["available", "reserved"];

export type JournalKind = "top-up" | "payout reserved" | "payout released" | "payout sent" | "opening";
export type Leg = { account: LedgerAccount; amount: bigint };
export type Journal = { key: string; kind: JournalKind; merchantId: string; chain: ChainId; token: string; symbol: string; legs: Leg[] };
/** posted: written. duplicate: this key was posted before, nothing changed. short: it would take an owed account below zero, nothing changed. */
export type PostResult = "posted" | "duplicate" | "short";

export type LedgerRow = { n: number; journal: string; kind: JournalKind; merchantId: string; chain: ChainId; token: string; symbol: string; account: LedgerAccount; amount: bigint; at: Date; hash: string };
export type LedgerHead = { n: number; hash: string };
export const GENESIS: LedgerHead = { n: 0, hash: "genesis" };

/** The journals Recievr writes. Keys make each one happen once, however often it's retried. */
export const journal = {
  topUp: (creditKey: string, merchantId: string, chain: ChainId, token: string, symbol: string, amount: bigint): Journal => ({
    key: creditKey,
    kind: "top-up",
    merchantId,
    chain,
    token,
    symbol,
    legs: [
      { account: "available", amount },
      { account: "inbound", amount: -amount },
    ],
  }),
  reserve: (p: PayoutRef): Journal => ({ ...base(p, "reserved", "payout reserved"), legs: [{ account: "available", amount: -p.amount }, { account: "reserved", amount: p.amount }] }),
  release: (p: PayoutRef): Journal => ({ ...base(p, "released", "payout released"), legs: [{ account: "reserved", amount: -p.amount }, { account: "available", amount: p.amount }] }),
  sent: (p: PayoutRef): Journal => ({ ...base(p, "sent", "payout sent"), legs: [{ account: "reserved", amount: -p.amount }, { account: "outbound", amount: p.amount }] }),
};
type PayoutRef = { id: string; merchantId: string; chain: ChainId; token: string; symbol: string; amount: bigint };
const base = (p: PayoutRef, step: string, kind: JournalKind) => ({ key: `payout:${p.id}:${step}`, kind, merchantId: p.merchantId, chain: p.chain, token: p.token.toLowerCase(), symbol: p.symbol });

/** Refuses a journal that doesn't balance or has an empty leg. */
export function checkJournal(j: Journal): void {
  if (j.legs.length < 2) throw new Error("a journal needs at least two legs");
  if (j.legs.some((l) => l.amount === 0n)) throw new Error("a journal leg can't be zero");
  if (new Set(j.legs.map((l) => l.account)).size !== j.legs.length) throw new Error("a journal names each account once");
  if (j.legs.reduce((s, l) => s + l.amount, 0n) !== 0n) throw new Error("a journal's legs must add up to zero");
}

export function rowHash(key: string, prev: string, r: Omit<LedgerRow, "hash">): string {
  return createHmac("sha256", key)
    .update([prev, r.n, r.journal, r.kind, r.merchantId, r.chain, r.token.toLowerCase(), r.symbol, r.account, r.amount.toString(), r.at.toISOString()].join("|"))
    .digest("hex");
}

export type BalanceRow = { merchantId: string; chain: ChainId; token: string; available: bigint; reserved: bigint };

/**
 * Checks the whole ledger, page by page: the chain of hashes, that every
 * journal adds up to zero, that no owed account went below zero, and that the
 * balances cache matches. Returns problems in plain words; none means clean.
 */
export async function verifyLedger(opts: {
  key: string;
  pages: (after: number) => Promise<LedgerRow[]>;
  head: LedgerHead;
  balances: BalanceRow[];
  /** A head copied off the machine earlier: the ledger must still contain it unchanged. */
  anchor?: LedgerHead;
}): Promise<string[]> {
  const problems: string[] = [];
  let prev = GENESIS;
  const sums = new Map<string, bigint>();
  const journals = new Map<string, bigint>();
  let anchorSeen = !opts.anchor || opts.anchor.n === 0;
  for (;;) {
    const page = await opts.pages(prev.n);
    if (page.length === 0) break;
    for (const r of page) {
      if (r.n !== prev.n + 1) {
        problems.push(`ledger row ${prev.n + 1} is missing`);
        return problems;
      }
      if (rowHash(opts.key, prev.hash, r) !== r.hash) {
        problems.push(`ledger row ${r.n} was changed`);
        return problems;
      }
      if (opts.anchor && r.n === opts.anchor.n) {
        if (r.hash !== opts.anchor.hash) problems.push(`ledger row ${r.n} differs from the copy kept off this machine`);
        anchorSeen = true;
      }
      journals.set(r.journal, (journals.get(r.journal) ?? 0n) + r.amount);
      if (OWED.includes(r.account)) {
        const k = `${r.merchantId}|${r.chain}|${r.token.toLowerCase()}|${r.account}`;
        const v = (sums.get(k) ?? 0n) + r.amount;
        sums.set(k, v);
        if (v < 0n) problems.push(`${r.merchantId} ${r.account} went below zero at row ${r.n}`);
      }
      prev = { n: r.n, hash: r.hash };
    }
  }
  if (prev.n !== opts.head.n || prev.hash !== opts.head.hash) problems.push(`the ledger ends at row ${prev.n} but its head says ${opts.head.n}`);
  if (!anchorSeen) problems.push(`the ledger no longer reaches row ${opts.anchor!.n}, which was copied off this machine`);
  for (const [j, total] of journals) if (total !== 0n) problems.push(`journal ${j.slice(0, 16)} doesn't add up to zero`);
  const cached = new Map<string, bigint>();
  for (const b of opts.balances) {
    cached.set(`${b.merchantId}|${b.chain}|${b.token.toLowerCase()}|available`, b.available);
    cached.set(`${b.merchantId}|${b.chain}|${b.token.toLowerCase()}|reserved`, b.reserved);
  }
  for (const k of new Set([...sums.keys(), ...cached.keys()])) {
    const want = sums.get(k) ?? 0n;
    const have = cached.get(k) ?? 0n;
    if (want !== have) {
      const [m, chain, , account] = k.split("|");
      problems.push(`${m} ${account} on ${chain} is ${have} in balances but ${want} in the ledger`);
    }
  }
  return problems;
}

/** What Recievr owes all merchants together, per chain and token: available plus reserved. */
export function liabilities(balances: BalanceRow[]): Map<string, bigint> {
  const out = new Map<string, bigint>();
  for (const b of balances) {
    const k = `${b.chain}:${b.token.toLowerCase()}`;
    out.set(k, (out.get(k) ?? 0n) + b.available + b.reserved);
  }
  return out;
}
