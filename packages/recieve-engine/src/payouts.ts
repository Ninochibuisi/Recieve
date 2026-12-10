/**
 * Sending: merchant payouts from a Recieve balance.
 *
 * The rules, in order:
 *  1. Destinations first. A payout can only go to an address the merchant
 *     added beforehand: it must pass its checksum, must not look like an
 *     address they already use, and is locked for 24 hours after adding.
 *  2. Balance only from the chain. Credit comes only from top-ups the
 *     chain confirms (succeeded, deep enough, a verified stablecoin, an
 *     unflagged sender), each credited once.
 *  3. Reserve atomically. Creating a payout moves the amount from available
 *     to reserved in one step that refuses to go below zero, so two
 *     requests at once can't spend the same balance.
 *  4. Caps and a second key. Per-payout and rolling 24-hour caps; above a
 *     threshold, a payout waits for the merchant's separate approval key.
 *  5. The signer sends, the chain confirms. A payout is complete only when
 *     the chain shows our own transfer at depth. Failures release the
 *     reserve.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  CHAINS,
  SETTLEMENT_ASSETS,
  confirmationsFor,
  evaluateForward,
  findVerified,
  isValidPayoutAddress,
  normalizeAddress,
  reviewSettlementChange,
  sameAddress,
  settlementUnlocksAt,
  unitsToCentsFloor,
  unitsToCentsCeil,
  type ChainId,
  type ChainTransfer,
  type DepositTransfer,
  type ForwardPlan,
  type WebhookEvent,
  type WebhookEventType,
  isSignerPending,
} from "@recieve/core";
import { EngineError, type RecieveEngine, type EnginePorts } from "./engine.js";
import { GENESIS, OWED, checkJournal, journal, rowHash, verifyLedger, type BalanceRow, type Journal, type LedgerHead, type LedgerRow, type PostResult } from "./ledger.js";
import { PLAIN, decode, encode, type EngineStore, type Outbox, type Sealer, type SqlClient } from "./store.js";

export type Destination = {
  id: string;
  merchantId: string;
  chain: ChainId;
  token: string;
  symbol: string;
  address: string;
  label: string;
  confirmedAt: Date;
  testTransferConfirmed?: boolean;
};

export type PayoutStatus = "pending_approval" | "queued" | "sent" | "confirmed" | "failed" | "cancelled";

export type Payout = {
  id: string;
  merchantId: string;
  destinationId: string;
  chain: ChainId;
  token: string;
  symbol: string;
  to: string;
  amount: bigint;
  amountCents: number;
  reference: string;
  status: PayoutStatus;
  createdAt: Date;
  approvedAt?: Date;
  /** Dashboard payouts: the member who asked for it, and the one who approved it. Never the same person. */
  requestedBy?: string;
  approvedBy?: string;
  hashes: string[];
  attempts: number;
  transfers: ChainTransfer[];
  failure?: string;
};

export type Balance = { chain: ChainId; token: string; symbol: string; available: bigint; reserved: bigint };

/* ------------------------------------------------------------------ */
/* Storage                                                             */
/* ------------------------------------------------------------------ */

export interface PayoutStore {
  putDestination(d: Destination): Promise<void>;
  destinations(merchantId: string): Promise<Destination[]>;
  getPayout(id: string): Promise<{ value: Payout; version: number } | null>;
  /** version null inserts. Refuses a stale version. */
  savePayout(p: Payout, version: number | null): Promise<void>;
  openPayouts(limit: number): Promise<string[]>;
  /** A merchant's most recent payouts, newest first. */
  payoutsFor(merchantId: string, limit: number): Promise<Payout[]>;
  sentSince(merchantId: string, since: Date): Promise<number>;
  balances(merchantId: string): Promise<Balance[]>;
  /**
   * Writes a journal to the ledger and updates the balances cache, as one step.
   * Each key is posted once; a journal that would take what a merchant is owed
   * below zero changes nothing.
   */
  post(j: Journal): Promise<PostResult>;
  /** Every balance, for reconciliation. */
  allBalances(): Promise<BalanceRow[]>;
  ledgerHead(): Promise<LedgerHead>;
  /** Checks the ledger end to end (see verifyLedger); no problems means clean. */
  verifyLedger(anchor?: LedgerHead): Promise<string[]>;
  setTopUpAddress(chainKey: string, merchantId: string): Promise<void>;
  topUpOwner(chainKey: string): Promise<string | null>;
  /** Every top-up "chain:address", for the watcher. */
  topUpKeys(): Promise<string[]>;
  setApprovalHash(merchantId: string, hash: string): Promise<void>;
  approvalHash(merchantId: string): Promise<string | null>;
  idempotent(key: string, value: string): Promise<string | null>;
}

export class MemoryPayoutStore implements PayoutStore {
  private dest = new Map<string, string>();
  private payouts = new Map<string, { data: string; version: number }>();
  private bal = new Map<string, Balance>();
  private rows: LedgerRow[] = [];
  private head: LedgerHead = GENESIS;
  private journals = new Set<string>();
  private readonly chainKey = "memory ledger";
  private topups = new Map<string, string>();
  private approval = new Map<string, string>();
  private idem = new Map<string, string>();

  async putDestination(d: Destination) {
    this.dest.set(d.id, encode(d));
  }
  async destinations(merchantId: string) {
    return [...this.dest.values()].map((t) => decode<Destination>(t)).filter((d) => d.merchantId === merchantId);
  }
  async getPayout(id: string) {
    const r = this.payouts.get(id);
    return r ? { value: decode<Payout>(r.data), version: r.version } : null;
  }
  async savePayout(p: Payout, version: number | null) {
    const cur = this.payouts.get(p.id);
    if (version === null ? !!cur : cur?.version !== version) throw new EngineError("BUSY", "payout changed; try again");
    this.payouts.set(p.id, { data: encode(p), version: (version ?? 0) + 1 });
  }
  async openPayouts(limit: number) {
    return [...this.payouts.entries()].filter(([, r]) => ["queued", "sent"].includes(decode<Payout>(r.data).status)).map(([id]) => id).slice(0, limit);
  }
  async sentSince(merchantId: string, since: Date) {
    let total = 0;
    for (const r of this.payouts.values()) {
      const p = decode<Payout>(r.data);
      if (p.merchantId === merchantId && p.createdAt >= since && !["failed", "cancelled"].includes(p.status)) total += p.amountCents;
    }
    return total;
  }
  async payoutsFor(merchantId: string, limit: number) {
    return [...this.payouts.values()].map((r) => decode<Payout>(r.data)).filter((p) => p.merchantId === merchantId).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, limit);
  }
  async balances(merchantId: string) {
    return [...this.bal.entries()].filter(([k]) => k.startsWith(`${merchantId}|`)).map(([, v]) => ({ ...v }));
  }
  async post(j: Journal): Promise<PostResult> {
    checkJournal(j);
    if (this.journals.has(j.key)) return "duplicate";
    const k = `${j.merchantId}|${j.chain}|${j.token.toLowerCase()}`;
    const cur = this.bal.get(k) ?? { chain: j.chain, token: j.token.toLowerCase(), symbol: j.symbol, available: 0n, reserved: 0n };
    const next = { ...cur };
    for (const l of j.legs) if (l.account === "available" || l.account === "reserved") next[l.account] += l.amount;
    if (next.available < 0n || next.reserved < 0n) return "short";
    this.journals.add(j.key);
    this.bal.set(k, next);
    const at = new Date();
    for (const l of j.legs) {
      const r = { n: this.head.n + 1, journal: j.key, kind: j.kind, merchantId: j.merchantId, chain: j.chain, token: j.token.toLowerCase(), symbol: j.symbol, account: l.account, amount: l.amount, at };
      const row = { ...r, hash: rowHash(this.chainKey, this.head.hash, r) };
      this.rows.push(row);
      this.head = { n: row.n, hash: row.hash };
    }
    return "posted";
  }
  async allBalances() {
    return [...this.bal.entries()].map(([k, v]) => ({ merchantId: k.split("|")[0] as string, chain: v.chain, token: v.token, available: v.available, reserved: v.reserved }));
  }
  async ledgerHead() {
    return this.head;
  }
  async verifyLedger(anchor?: LedgerHead) {
    return verifyLedger({ key: this.chainKey, head: this.head, balances: await this.allBalances(), pages: async (after) => this.rows.filter((r) => r.n > after).slice(0, 5000), ...(anchor ? { anchor } : {}) });
  }
  /** Tests only: what an attacker with access to memory could do. */
  tamper(fn: (rows: LedgerRow[], balances: Map<string, Balance>) => void) {
    fn(this.rows, this.bal);
  }
  async setTopUpAddress(k: string, m: string) {
    this.topups.set(k, m);
  }
  async topUpOwner(k: string) {
    return this.topups.get(k) ?? null;
  }
  async topUpKeys() {
    return [...this.topups.keys()];
  }
  async setApprovalHash(m: string, h: string) {
    this.approval.set(m, h);
  }
  async approvalHash(m: string) {
    return this.approval.get(m) ?? null;
  }
  async idempotent(key: string, value: string) {
    const prior = this.idem.get(key);
    if (prior !== undefined) return prior;
    this.idem.set(key, value);
    return null;
  }
}

export const PAYOUT_SCHEMA = `
create table if not exists recieve_destinations (id text primary key, merchant_id text not null, data jsonb not null);
create table if not exists recieve_payouts (id text primary key, merchant_id text not null, status text not null, amount_cents bigint not null, created_at timestamptz not null, version integer not null, data jsonb not null);
create table if not exists recieve_balances (merchant_id text not null, chain text not null, token text not null, symbol text not null, available numeric(78,0) not null check (available >= 0), reserved numeric(78,0) not null check (reserved >= 0), primary key (merchant_id, chain, token));
create table if not exists recieve_credits (key text primary key, merchant_id text not null, amount numeric(78,0) not null, created_at timestamptz not null default now());
create table if not exists recieve_journals (key text primary key, kind text not null, at timestamptz not null);
create table if not exists recieve_ledger (n bigint primary key, journal text not null, kind text not null, merchant_id text not null, chain text not null, token text not null, symbol text not null, account text not null, amount numeric(78,0) not null, at timestamptz not null, hash text not null);
create index if not exists recieve_ledger_journal on recieve_ledger (journal);
create table if not exists recieve_ledger_head (id integer primary key check (id = 1), n bigint not null, hash text not null);
insert into recieve_ledger_head (id, n, hash) values (1, 0, 'genesis') on conflict (id) do nothing;
insert into recieve_journals (key, kind, at) select key, 'top-up', created_at from recieve_credits on conflict (key) do nothing;
create table if not exists recieve_topups (chain_key text primary key, merchant_id text not null, sealed text not null);
create table if not exists recieve_approval_keys (merchant_id text primary key, hash text not null);
create table if not exists recieve_payout_idem (key text primary key, value text not null)
`;

/**
 * The database itself refuses to change or remove ledger rows and journal
 * keys, whoever asks. (Separate roles, in docs/sql/recieve-roles.sql, stop the
 * app's own login from dropping these.)
 */
export const LEDGER_GUARDS = [
  `create or replace function recieve_append_only() returns trigger language plpgsql as $f$ begin raise exception 'the ledger is append-only: % on % refused', tg_op, tg_table_name; end $f$`,
  ...["recieve_ledger", "recieve_journals"].flatMap((t) => [
    `drop trigger if exists ${t}_frozen on ${t}`,
    `create trigger ${t}_frozen before update or delete on ${t} for each row execute function recieve_append_only()`,
    `drop trigger if exists ${t}_no_truncate on ${t}`,
    `create trigger ${t}_no_truncate before truncate on ${t} for each statement execute function recieve_append_only()`,
  ]),
];

const SHORT = Symbol("short");

export class SqlPayoutStore implements PayoutStore {
  constructor(
    private readonly db: SqlClient,
    private readonly sealer: Sealer = PLAIN,
  ) {}
  private box(v: unknown, bind: string): string {
    return this.sealer.seal(encode(v), bind);
  }
  private unbox<T>(t: string, bind: string): T {
    return decode<T>(this.sealer.open(t, bind));
  }
  async migrate() {
    for (const stmt of PAYOUT_SCHEMA.split(";").map((x) => x.trim()).filter(Boolean)) await this.db.query(stmt);
    for (const stmt of LEDGER_GUARDS) await this.db.query(stmt);
  }
  async putDestination(d: Destination) {
    await this.db.query(`insert into recieve_destinations (id, merchant_id, data) values ($1, $2, $3::jsonb) on conflict (id) do update set data = excluded.data`, [d.id, d.merchantId, this.box(d, `destination:${d.merchantId}:${d.id}`)]);
  }
  async destinations(merchantId: string) {
    const r = await this.db.query<{ id: string; data: string }>(`select id, data::text as data from recieve_destinations where merchant_id = $1`, [merchantId]);
    return r.rows.map((x) => this.unbox<Destination>(x.data, `destination:${merchantId}:${x.id}`));
  }
  async getPayout(id: string) {
    const r = await this.db.query<{ merchant_id: string; data: string; version: number }>(`select merchant_id, data::text as data, version from recieve_payouts where id = $1`, [id]);
    return r.rows[0] ? { value: this.unbox<Payout>(r.rows[0].data, `payout:${r.rows[0].merchant_id}:${id}`), version: Number(r.rows[0].version) } : null;
  }
  async savePayout(p: Payout, version: number | null) {
    if (version === null) {
      await this.db.query(`insert into recieve_payouts (id, merchant_id, status, amount_cents, created_at, version, data) values ($1, $2, $3, $4, $5, 1, $6::jsonb)`, [p.id, p.merchantId, p.status, p.amountCents, p.createdAt.toISOString(), this.box(p, `payout:${p.merchantId}:${p.id}`)]);
      return;
    }
    const r = await this.db.query(`update recieve_payouts set status = $3, version = version + 1, data = $4::jsonb where id = $1 and version = $2`, [p.id, version, p.status, this.box(p, `payout:${p.merchantId}:${p.id}`)]);
    if ((r.affectedRows ?? r.rowCount ?? 0) !== 1) throw new EngineError("BUSY", "payout changed; try again");
  }
  async openPayouts(limit: number) {
    const r = await this.db.query<{ id: string }>(`select id from recieve_payouts where status in ('queued', 'sent') order by created_at limit $1`, [limit]);
    return r.rows.map((x) => x.id);
  }
  async sentSince(merchantId: string, since: Date) {
    const r = await this.db.query<{ total: string | null }>(`select sum(amount_cents)::text as total from recieve_payouts where merchant_id = $1 and created_at >= $2 and status not in ('failed', 'cancelled')`, [merchantId, since.toISOString()]);
    return Number(r.rows[0]?.total ?? 0);
  }
  async payoutsFor(merchantId: string, limit: number) {
    const r = await this.db.query<{ id: string; data: string }>(`select id, data::text as data from recieve_payouts where merchant_id = $1 order by created_at desc limit $2`, [merchantId, limit]);
    return r.rows.map((x) => this.unbox<Payout>(x.data, `payout:${merchantId}:${x.id}`));
  }
  async balances(merchantId: string) {
    const r = await this.db.query<{ chain: ChainId; token: string; symbol: string; available: string; reserved: string }>(`select chain, token, symbol, available::text as available, reserved::text as reserved from recieve_balances where merchant_id = $1`, [merchantId]);
    return r.rows.map((x) => ({ chain: x.chain, token: x.token, symbol: x.symbol, available: BigInt(x.available), reserved: BigInt(x.reserved) }));
  }
  /** The key for the ledger's hash chain: derived from the data key, so it isn't in the database. */
  private get chainKey() {
    return this.sealer.tag("recieve ledger chain v1");
  }
  async post(j: Journal): Promise<PostResult> {
    checkJournal(j);
    const token = j.token.toLowerCase();
    const dA = j.legs.find((l) => l.account === "available")?.amount ?? 0n;
    const dR = j.legs.find((l) => l.account === "reserved")?.amount ?? 0n;
    try {
      return await this.db.transaction(async (tx) => {
        // Top-up keys are the same keyed hashes the old credits table used, so nothing credited before is credited again.
        const ins = await tx.query(`insert into recieve_journals (key, kind, at) values ($1, $2, now()) on conflict (key) do nothing`, [this.sealer.tag(j.key), j.kind]);
        if ((ins.affectedRows ?? ins.rowCount ?? 0) !== 1) return "duplicate" as const;
        if (dA !== 0n || dR !== 0n) {
          // A guarded update: applies only while both sides stay non-negative, in one statement.
          const r = await tx.query(
            `update recieve_balances set available = available + $4::numeric, reserved = reserved + $5::numeric
              where merchant_id = $1 and chain = $2 and token = $3 and available + $4::numeric >= 0 and reserved + $5::numeric >= 0`,
            [j.merchantId, j.chain, token, dA.toString(), dR.toString()],
          );
          if ((r.affectedRows ?? r.rowCount ?? 0) !== 1) {
            if (dA < 0n || dR < 0n) throw SHORT; // a debit against a missing or short balance
            await tx.query(
              `insert into recieve_balances (merchant_id, chain, token, symbol, available, reserved) values ($1, $2, $3, $4, $5::numeric, $6::numeric)
               on conflict (merchant_id, chain, token) do update set available = recieve_balances.available + $5::numeric, reserved = recieve_balances.reserved + $6::numeric`,
              [j.merchantId, j.chain, token, j.symbol, dA.toString(), dR.toString()],
            );
          }
        }
        await this.appendRows(tx, j);
        return "posted" as const;
      });
    } catch (err) {
      if (err === SHORT) return "short";
      throw err;
    }
  }
  /** Adds a journal's legs to the end of the chain. The head row is locked, so the chain has one order. */
  private async appendRows(tx: SqlClient, j: Journal) {
    const h = await tx.query<{ n: string | number; hash: string }>(`select n, hash from recieve_ledger_head where id = 1 for update`);
    let head: LedgerHead = { n: Number(h.rows[0]!.n), hash: h.rows[0]!.hash };
    const at = new Date();
    for (const l of j.legs) {
      const r = { n: head.n + 1, journal: this.sealer.tag(j.key), kind: j.kind, merchantId: j.merchantId, chain: j.chain, token: j.token.toLowerCase(), symbol: j.symbol, account: l.account, amount: l.amount, at };
      const hash = rowHash(this.chainKey, head.hash, r);
      await tx.query(`insert into recieve_ledger (n, journal, kind, merchant_id, chain, token, symbol, account, amount, at, hash) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::numeric, $10, $11)`, [r.n, r.journal, r.kind, r.merchantId, r.chain, r.token, r.symbol, r.account, l.amount.toString(), at.toISOString(), hash]);
      head = { n: r.n, hash };
    }
    await tx.query(`update recieve_ledger_head set n = $1, hash = $2 where id = 1`, [head.n, head.hash]);
  }
  async allBalances() {
    const r = await this.db.query<{ merchant_id: string; chain: ChainId; token: string; available: string; reserved: string }>(`select merchant_id, chain, token, available::text as available, reserved::text as reserved from recieve_balances`);
    return r.rows.map((x) => ({ merchantId: x.merchant_id, chain: x.chain, token: x.token, available: BigInt(x.available), reserved: BigInt(x.reserved) }));
  }
  async ledgerHead() {
    const r = await this.db.query<{ n: string | number; hash: string }>(`select n, hash from recieve_ledger_head where id = 1`);
    return { n: Number(r.rows[0]!.n), hash: r.rows[0]!.hash };
  }
  async verifyLedger(anchor?: LedgerHead) {
    const pages = async (after: number) => {
      const r = await this.db.query<{ n: string | number; journal: string; kind: LedgerRow["kind"]; merchant_id: string; chain: ChainId; token: string; symbol: string; account: LedgerRow["account"]; amount: string; at: Date | string; hash: string }>(
        `select n, journal, kind, merchant_id, chain, token, symbol, account, amount::text as amount, at, hash from recieve_ledger where n > $1 order by n limit 5000`,
        [after],
      );
      return r.rows.map((x) => ({ n: Number(x.n), journal: x.journal, kind: x.kind, merchantId: x.merchant_id, chain: x.chain, token: x.token, symbol: x.symbol, account: x.account, amount: BigInt(x.amount), at: new Date(x.at), hash: x.hash }));
    };
    return verifyLedger({ key: this.chainKey, head: await this.ledgerHead(), balances: await this.allBalances(), pages, ...(anchor ? { anchor } : {}) });
  }
  /**
   * Balances that existed before the ledger: one opening journal for each
   * difference between the balances and the ledger, so the two agree again.
   * Dry run by default: returns what it would write and writes nothing.
   */
  async openFromBalances(apply = false): Promise<Journal[]> {
    const owed = new Map<string, bigint>();
    for (let after = 0; ; ) {
      const r = await this.db.query<{ n: string | number; merchant_id: string; chain: string; token: string; account: string; amount: string }>(`select n, merchant_id, chain, token, account, amount::text as amount from recieve_ledger where n > $1 order by n limit 5000`, [after]);
      if (r.rows.length === 0) break;
      for (const x of r.rows) {
        if (OWED.includes(x.account as LedgerRow["account"])) owed.set(`${x.merchant_id}|${x.chain}|${x.token}|${x.account}`, (owed.get(`${x.merchant_id}|${x.chain}|${x.token}|${x.account}`) ?? 0n) + BigInt(x.amount));
        after = Number(x.n);
      }
    }
    const symbols = await this.db.query<{ merchant_id: string; chain: string; token: string; symbol: string }>(`select merchant_id, chain, token, symbol from recieve_balances`);
    const out: Journal[] = [];
    for (const b of await this.allBalances()) {
      const legs = (["available", "reserved"] as const)
        .map((account) => ({ account, amount: b[account] - (owed.get(`${b.merchantId}|${b.chain}|${b.token}|${account}`) ?? 0n) }))
        .filter((l) => l.amount !== 0n);
      if (legs.length === 0) continue;
      const total = legs.reduce((s, l) => s + l.amount, 0n);
      const symbol = symbols.rows.find((x) => x.merchant_id === b.merchantId && x.chain === b.chain && x.token === b.token)?.symbol ?? "";
      out.push({ key: `opening:${b.merchantId}:${b.chain}:${b.token}:${legs.map((l) => l.amount).join(":")}`, kind: "opening", merchantId: b.merchantId, chain: b.chain, token: b.token, symbol, legs: total === 0n ? legs : [...legs, { account: "opening", amount: -total }] });
    }
    if (apply) {
      for (const j of out) {
        checkJournal(j);
        // The balances already hold these amounts: only the ledger is written.
        await this.db.transaction(async (tx) => {
          await tx.query(`insert into recieve_journals (key, kind, at) values ($1, $2, now())`, [this.sealer.tag(j.key), j.kind]);
          await this.appendRows(tx, j);
        });
      }
    }
    return out;
  }
  async setTopUpAddress(k: string, m: string) {
    await this.db.query(`insert into recieve_topups (chain_key, merchant_id, sealed) values ($1, $2, $3) on conflict do nothing`, [this.sealer.tag(k), m, this.sealer.seal(k, `topup:${m}:${this.sealer.tag(k)}`)]);
  }
  async topUpOwner(k: string) {
    const tag = this.sealer.tag(k);
    const r = await this.db.query<{ merchant_id: string; sealed: string }>(`select merchant_id, sealed from recieve_topups where chain_key = $1`, [tag]);
    const row = r.rows[0];
    if (!row) return null;
    // The owner column is checked against the sealed record, so editing it can't redirect a top-up.
    if (this.sealer.open(row.sealed, `topup:${row.merchant_id}:${tag}`) !== k) throw new Error("top-up record doesn't match its address");
    return row.merchant_id;
  }
  async topUpKeys() {
    const r = await this.db.query<{ chain_key: string; merchant_id: string; sealed: string }>(`select chain_key, merchant_id, sealed from recieve_topups`);
    return r.rows.map((x) => this.sealer.open(x.sealed, `topup:${x.merchant_id}:${x.chain_key}`));
  }
  async setApprovalHash(m: string, h: string) {
    await this.db.query(`insert into recieve_approval_keys (merchant_id, hash) values ($1, $2) on conflict (merchant_id) do update set hash = excluded.hash`, [m, h]);
  }
  async approvalHash(m: string) {
    const r = await this.db.query<{ hash: string }>(`select hash from recieve_approval_keys where merchant_id = $1`, [m]);
    return r.rows[0]?.hash ?? null;
  }
  async idempotent(key: string, value: string) {
    const r = await this.db.query<{ value: string }>(`insert into recieve_payout_idem (key, value) values ($1, $2) on conflict (key) do update set key = excluded.key returning value`, [this.sealer.tag(key), this.sealer.seal(value, `payout-idem:${this.sealer.tag(key)}`)]);
    const stored = r.rows[0] ? this.sealer.open(r.rows[0].value, `payout-idem:${this.sealer.tag(key)}`) : undefined;
    return stored !== undefined && stored !== value ? stored : null;
  }
}

/* ------------------------------------------------------------------ */
/* Service                                                             */
/* ------------------------------------------------------------------ */

export type PayoutConfig = {
  pepper: string;
  /** Recieve hot wallet per chain: payouts are sent from it. */
  hotWallets: Partial<Record<ChainId, string>>;
  maxPayoutCents: number;
  /** Smaller payouts cost more to send than they move, and would slip fractions of a cent past the daily limit. */
  minPayoutCents: number;
  dailyMaxCents: number;
  /** Payouts at or above this need the approval key. */
  approvalAboveCents: number;
  maxSignerAttempts: number;
  /** Told of every event sent to a merchant, so owners can be alerted too. */
  onEvent?: (merchantId: string, type: WebhookEventType, data: Record<string, unknown>) => void;
  /** Told of a payout far above what this project usually sends. */
  onUnusual?: (u: { merchantId: string; payoutId: string; cents: number; usualCents: number | null; chain: ChainId; to: string }) => void;
};

/** Far above usual: more than three times the project's largest recent payout (and at least $500), or a first payout of $1,000 or more. */
export function unusualPayout(cents: number, recentCents: number[]): { usualCents: number | null } | null {
  if (recentCents.length === 0) return cents >= 100_000 ? { usualCents: null } : null;
  const usual = Math.max(...recentCents);
  return cents >= 50_000 && cents > 3 * usual ? { usualCents: usual } : null;
}

export const DEFAULT_PAYOUT_LIMITS = { maxPayoutCents: 5_000_000, minPayoutCents: 100, dailyMaxCents: 20_000_000, approvalAboveCents: 100_000, maxSignerAttempts: 5 } as const;

const keyHash = (pepper: string, secret: string) => createHmac("sha256", pepper).update(`approval:${secret}`).digest("hex");
const safeEq = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export class PayoutService {
  private readonly cfg: PayoutConfig;

  constructor(
    private readonly engine: RecieveEngine,
    private readonly ports: Pick<EnginePorts, "clock" | "random" | "signer" | "deposits" | "screening">,
    private readonly outbox: Pick<EngineStore, "appendOutbox">,
    private readonly store: PayoutStore,
    config: Pick<PayoutConfig, "pepper" | "hotWallets"> & Partial<PayoutConfig>,
  ) {
    this.cfg = { ...DEFAULT_PAYOUT_LIMITS, ...config };
  }

  /* ---------- destinations ---------- */

  async addDestination(apiKey: string, input: { chain: ChainId; symbol: string; address: string; label?: string }): Promise<Destination & { usableFrom: string }> {
    return this.addDestinationFor((await this.engine.authenticate(apiKey, "payouts:write")).id, input);
  }

  /** Merchant dashboard: the caller has already checked the member's role and passkey touch. */
  async addDestinationFor(merchantId: string, input: { chain: ChainId; symbol: string; address: string; label?: string }): Promise<Destination & { usableFrom: string }> {
    const m = await this.engine.merchant(merchantId);
    const asset = SETTLEMENT_ASSETS.find((a) => a.chain === input.chain && a.symbol === input.symbol);
    if (!asset) throw new EngineError("INVALID_REQUEST", "payouts are made in USDC or USDT on supported networks");
    if (!isValidPayoutAddress(input.chain, input.address)) throw new EngineError("INVALID_REQUEST", "the address fails its checksum for this network");
    const existing = await this.store.destinations(m.id);
    const known = [...existing.filter((d) => d.chain === input.chain).map((d) => d.address), m.settlement.chain === input.chain ? m.settlement.address : ""].filter(Boolean);
    if (known.some((k) => sameAddress(input.chain, k, input.address))) throw new EngineError("INVALID_REQUEST", "this address is already a destination");
    // Recieve's own wallets and top-up addresses: money sent there would loop back or vanish into Recieve's books.
    const hot = this.cfg.hotWallets[input.chain];
    if ((hot && sameAddress(input.chain, hot, input.address)) || (await this.store.topUpOwner(`${input.chain}:${input.address.toLowerCase()}`)) || (await this.engine.isDepositAddress(input.chain, input.address))) throw new EngineError("INVALID_REQUEST", "this is one of Recieve's own addresses, not yours");
    const issues = reviewSettlementChange(null, input.chain, input.address, known);
    if (issues.includes("lookalike_of_known")) throw new EngineError("INVALID_REQUEST", "this address looks like one you already use; that is how address-poisoning theft works, so it is refused");
    const d: Destination = {
      id: this.ports.random.id("dst"),
      merchantId: m.id,
      chain: input.chain,
      token: asset.address,
      symbol: asset.symbol,
      address: normalizeAddress(input.chain, input.address),
      label: (input.label ?? "").slice(0, 60),
      confirmedAt: this.ports.clock.now(),
    };
    await this.store.putDestination(d);
    // A new way for money to leave: the project hears at once, a day before it can be used.
    await this.engine.notify(m, "project.payout_destination_added", { destination_id: d.id, chain: d.chain, symbol: d.symbol, address: d.address, label: d.label, usable_from: settlementUnlocksAt(d).toISOString() });
    return { ...d, usableFrom: settlementUnlocksAt(d).toISOString() };
  }

  async listDestinations(apiKey: string) {
    const m = await this.engine.authenticate(apiKey, "payouts:read");
    return (await this.store.destinations(m.id)).map((d) => ({ ...d, usableFrom: settlementUnlocksAt(d).toISOString() }));
  }

  /** Issues the approval key, shown once. Large payouts need it. Issuing again replaces it. */
  async issueApprovalKey(apiKey: string): Promise<string> {
    return this.issueApprovalKeyFor((await this.engine.authenticate(apiKey)).id);
  }

  async issueApprovalKeyFor(merchantId: string): Promise<string> {
    const m = { id: merchantId };
    const secret = `rcak_${randomBytes(32).toString("base64url")}`;
    await this.store.setApprovalHash(m.id, keyHash(this.cfg.pepper, secret));
    return secret;
  }

  /* ---------- funding ---------- */

  async topUpAddress(apiKey: string, chain: ChainId): Promise<{ chain: ChainId; address: string }> {
    const m = await this.engine.authenticate(apiKey, "payouts:write");
    if (!SETTLEMENT_ASSETS.some((a) => a.chain === chain)) throw new EngineError("INVALID_REQUEST", "top-ups are in USDC or USDT on supported networks");
    const { address } = await this.ports.deposits.allocate(chain, `topup:${m.id}`);
    await this.store.setTopUpAddress(`${chain}:${address.toLowerCase()}`, m.id);
    return { chain, address };
  }

  /** A watcher saw a transfer into a top-up address. Credited once, only when the chain proves it. */
  async ingestTopUp(chain: ChainId, address: string, t: DepositTransfer): Promise<"credited" | "pending" | "ignored"> {
    const merchantId = await this.store.topUpOwner(`${chain}:${address.toLowerCase()}`);
    if (!merchantId) return "ignored";
    const token = findVerified(chain, t.token);
    if (!token || !SETTLEMENT_ASSETS.some((a) => a.chain === chain && sameAddress(chain, a.address, t.token))) return "ignored";
    if (!t.canonical || !t.succeeded || t.amount <= 0n) return "ignored";
    for (const s of t.senders) if (await this.ports.screening.isFlagged(chain, s)) return "ignored";
    const cents = unitsToCentsFloor(t.amount, token.decimals);
    if (t.depth < confirmationsFor(chain, cents)) return "pending";
    const fresh = (await this.store.post(journal.topUp(`${chain}:${t.txHash.toLowerCase()}:${t.logIndex}`, merchantId, chain, token.address, token.symbol, t.amount))) === "posted";
    if (fresh) await this.emit(merchantId, "balance.credited", { chain, symbol: token.symbol, amount: t.amount.toString(), tx_hash: t.txHash });
    return fresh ? "credited" : "ignored";
  }

  async balance(apiKey: string) {
    const m = await this.engine.authenticate(apiKey, "payouts:read");
    return this.store.balances(m.id);
  }

  /* ---------- payouts ---------- */

  async createPayout(apiKey: string, body: { destination_id: string; amount: string; reference: string }, idempotencyKey: string): Promise<Payout> {
    return this.createPayoutFor((await this.engine.authenticate(apiKey, "payouts:write")).id, body, idempotencyKey);
  }

  /** Merchant dashboard: records who asked, so a large one needs someone else to approve it. */
  async createPayoutFor(merchantId: string, body: { destination_id: string; amount: string; reference: string }, idempotencyKey: string, requestedBy?: string): Promise<Payout> {
    const m = { id: merchantId };
    if (!/^[A-Za-z0-9_.:-]{8,128}$/.test(idempotencyKey)) throw new EngineError("INVALID_REQUEST", "idempotency key must be 8 to 128 safe characters");
    const id = this.ports.random.id("po");
    const prior = await this.store.idempotent(`${m.id}:${idempotencyKey}`, `${id}|${body.destination_id}|${body.amount}|${body.reference}`);
    if (prior) {
      const [priorId, dst, amt, ref] = prior.split("|");
      if (dst !== body.destination_id || amt !== body.amount || ref !== body.reference) throw new EngineError("IDEMPOTENCY_CONFLICT", "this idempotency key was used for a different payout");
      const p = await this.store.getPayout(priorId as string);
      if (p) return p.value;
    }
    if (typeof body.reference !== "string" || body.reference.length < 1 || body.reference.length > 100) throw new EngineError("INVALID_REQUEST", "reference must be 1 to 100 characters");
    const dest = (await this.store.destinations(m.id)).find((d) => d.id === body.destination_id);
    if (!dest) throw new EngineError("NOT_FOUND", "destination not found");
    const now = this.ports.clock.now();
    if (now < settlementUnlocksAt(dest)) throw new EngineError("INVALID_REQUEST", `this destination can receive payouts from ${settlementUnlocksAt(dest).toISOString()}`);
    if (!CHAINS[dest.chain].checksummedAddresses && !dest.testTransferConfirmed) throw new EngineError("INVALID_REQUEST", "confirm a test transfer to this destination first");
    const token = findVerified(dest.chain, dest.token);
    if (!token) throw new EngineError("INVALID_REQUEST", "unsupported payout asset");
    if (typeof body.amount !== "string" || !/^\d{1,12}(\.\d{1,6})?$/.test(body.amount)) throw new EngineError("INVALID_REQUEST", "amount must be a plain decimal, like 125.50");
    const [whole, frac = ""] = body.amount.split(".");
    const amount = BigInt(whole as string) * 10n ** BigInt(token.decimals) + BigInt(frac.padEnd(token.decimals, "0") || "0");
    if (amount <= 0n) throw new EngineError("INVALID_REQUEST", "amount must be more than zero");
    // Limits count every fraction of a cent upward, so nothing rounds out of them.
    const cents = unitsToCentsCeil(amount, token.decimals);
    if (cents < this.cfg.minPayoutCents) throw new EngineError("INVALID_REQUEST", `the smallest payout is ${(this.cfg.minPayoutCents / 100).toFixed(2)}`);
    if (cents > this.cfg.maxPayoutCents) throw new EngineError("INVALID_REQUEST", "amount is above the per-payout limit");
    const day = await this.store.sentSince(m.id, new Date(now.getTime() - 86_400_000));
    if (day + cents > this.cfg.dailyMaxCents) throw new EngineError("INVALID_REQUEST", "this would pass the 24-hour payout limit");
    if (!this.cfg.hotWallets[dest.chain]) throw new EngineError("INVALID_REQUEST", "payouts on this network aren't available right now");
    // Reserve first: refuses atomically if the balance doesn't cover it.
    if ((await this.store.post(journal.reserve({ id, merchantId: m.id, chain: dest.chain, token: token.address, symbol: token.symbol, amount }))) !== "posted") throw new EngineError("INVALID_REQUEST", "not enough available balance");
    const p: Payout = {
      id,
      merchantId: m.id,
      destinationId: dest.id,
      chain: dest.chain,
      token: token.address,
      symbol: token.symbol,
      to: dest.address,
      amount,
      amountCents: cents,
      reference: body.reference,
      // Saved first in a state the payout worker never picks up, until the day's total is counted again below.
      status: "pending_approval",
      createdAt: now,
      ...(requestedBy ? { requestedBy } : {}),
      hashes: [],
      attempts: 0,
      transfers: [],
    };
    const recent = (await this.store.payoutsFor(m.id, 20)).filter((x) => !["failed", "cancelled"].includes(x.status)).map((x) => x.amountCents);
    await this.store.savePayout(p, null);
    // Counted again now that this payout is saved: payouts made at the same moment (or on other servers) each
    // saw room before any was saved. The last to count sees every one that stays, so the day can't be passed.
    if ((await this.store.sentSince(m.id, new Date(now.getTime() - 86_400_000))) > this.cfg.dailyMaxCents) {
      const cur = await this.store.getPayout(id);
      if (cur && cur.value.hashes.length === 0 && cur.value.status !== "cancelled") {
        await this.store.savePayout({ ...cur.value, status: "cancelled" }, cur.version);
        await this.store.post(journal.release(cur.value));
      }
      throw new EngineError("INVALID_REQUEST", "this would pass the 24-hour payout limit");
    }
    if (cents < this.cfg.approvalAboveCents) {
      const queued = { ...p, status: "queued" as const };
      await this.store.savePayout(queued, 1);
      p.status = queued.status;
    }
    const odd = unusualPayout(cents, recent);
    if (odd) this.cfg.onUnusual?.({ merchantId: m.id, payoutId: p.id, cents, usualCents: odd.usualCents, chain: p.chain, to: p.to });
    return p;
  }

  async approvePayout(apiKey: string, approvalKey: string, id: string): Promise<Payout> {
    return this.approveFor((await this.engine.authenticate(apiKey)).id, approvalKey, id);
  }

  /** Owner dashboard: approving still needs the project's separate approval key. */
  async approveFor(merchantId: string, approvalKey: string, id: string): Promise<Payout> {
    const m = { id: merchantId };
    const hash = await this.store.approvalHash(m.id);
    if (!hash || typeof approvalKey !== "string" || !safeEq(keyHash(this.cfg.pepper, approvalKey), hash)) throw new EngineError("UNAUTHORIZED", "invalid approval key");
    const st = await this.store.getPayout(id);
    if (!st || st.value.merchantId !== m.id) throw new EngineError("NOT_FOUND", "payout not found");
    if (st.value.status !== "pending_approval") throw new EngineError("INVALID_REQUEST", "this payout isn't waiting for approval");
    const p = { ...st.value, status: "queued" as const, approvedAt: this.ports.clock.now() };
    await this.store.savePayout(p, st.version);
    return p;
  }

  /**
   * Merchant dashboard: a second person approves. The caller has checked the
   * member's role and a fresh passkey touch; this refuses the person who asked.
   */
  async approveByMember(merchantId: string, id: string, memberId: string): Promise<Payout> {
    const st = await this.store.getPayout(id);
    if (!st || st.value.merchantId !== merchantId) throw new EngineError("NOT_FOUND", "payout not found");
    if (st.value.status !== "pending_approval") throw new EngineError("INVALID_REQUEST", "this payout isn't waiting for approval");
    if (!memberId || st.value.requestedBy === memberId) throw new EngineError("FORBIDDEN", "someone other than the person who asked for this payout has to approve it");
    const p = { ...st.value, status: "queued" as const, approvedAt: this.ports.clock.now(), approvedBy: memberId };
    await this.store.savePayout(p, st.version);
    return p;
  }

  async cancelPayout(apiKey: string, id: string): Promise<Payout> {
    return this.cancelFor((await this.engine.authenticate(apiKey, "payouts:write")).id, id);
  }

  async cancelFor(merchantId: string, id: string): Promise<Payout> {
    const m = { id: merchantId };
    const st = await this.store.getPayout(id);
    if (!st || st.value.merchantId !== m.id) throw new EngineError("NOT_FOUND", "payout not found");
    if (st.value.status !== "pending_approval" && !(st.value.status === "queued" && st.value.hashes.length === 0)) throw new EngineError("INVALID_REQUEST", "this payout can no longer be cancelled");
    const p = { ...st.value, status: "cancelled" as const };
    await this.store.savePayout(p, st.version);
    await this.store.post(journal.release(p));
    return p;
  }

  /** Owner dashboard: everything about a project's money out. */
  async overviewFor(merchantId: string) {
    const [balances, payouts, destinations] = await Promise.all([this.store.balances(merchantId), this.store.payoutsFor(merchantId, 50), this.store.destinations(merchantId)]);
    return { balances, payouts, destinations: destinations.map((d) => ({ ...d, usableFrom: settlementUnlocksAt(d).toISOString() })), approvalKeySet: (await this.store.approvalHash(merchantId)) !== null };
  }

  async getPayout(apiKey: string, id: string): Promise<Payout> {
    const m = await this.engine.authenticate(apiKey, "payouts:read");
    const st = typeof id === "string" ? await this.store.getPayout(id) : null;
    if (!st || st.value.merchantId !== m.id) throw new EngineError("NOT_FOUND", "payout not found");
    return st.value;
  }

  /** A watcher saw a transfer out of the hot wallet for this payout. */
  async ingestPayoutTransfer(id: string, t: ChainTransfer): Promise<void> {
    const st = await this.store.getPayout(id);
    if (!st || st.value.status !== "sent") return;
    const p = st.value;
    const i = p.transfers.findIndex((x) => x.txHash === t.txHash && x.logIndex === t.logIndex);
    if (i >= 0) p.transfers[i] = t;
    else p.transfers.push(t);
    await this.store.savePayout(p, st.version);
  }

  /** Sends queued payouts through the signer and confirms sent ones from the chain. */
  async tick(): Promise<void> {
    for (const id of await this.store.openPayouts(200)) {
      const st = await this.store.getPayout(id);
      if (!st) continue;
      const p = st.value;
      const plan: ForwardPlan = { idempotencyKey: `payout:${p.id}`, chain: p.chain, token: p.token, to: p.to, merchantAmount: p.amount, feeAmount: 0n };
      try {
        if (p.status === "queued") {
          try {
            const { txHash } = await this.ports.signer.forward(plan);
            p.hashes.push(txHash);
            p.status = "sent";
          } catch (err) {
            p.failure = err instanceof Error ? err.message.slice(0, 200) : "signer error";
            if (isSignerPending(err)) {
              await this.store.savePayout(p, st.version);
              continue;
            }
            p.attempts++;
            if (p.attempts >= this.cfg.maxSignerAttempts) p.status = "failed";
          }
          // The status is saved before the money is released, so a payout that loses a race can't be both sent and refunded.
          await this.store.savePayout(p, st.version);
          if (p.status === "failed") await this.failed(p);
        } else if (p.status === "sent") {
          const hot = this.cfg.hotWallets[p.chain] as string;
          if (evaluateForward(plan, hot, p.hashes, p.transfers) === "settled") {
            p.status = "confirmed";
            await this.store.savePayout(p, st.version);
            await this.store.post(journal.sent(p));
            await this.emit(p.merchantId, "payout.sent", { payout_id: p.id, chain: p.chain, to: p.to, amount: p.amount.toString(), symbol: p.symbol, tx_hash: p.hashes[0], reference: p.reference });
          }
        }
      } catch (err) {
        if (!(err instanceof EngineError && err.code === "BUSY")) throw err;
      }
    }
  }

  private async failed(p: Payout) {
    await this.store.post(journal.release(p));
    await this.emit(p.merchantId, "payout.failed", { payout_id: p.id, reason: "the payout could not be sent; the amount is back in your balance", reference: p.reference });
  }

  private async emit(merchantId: string, type: WebhookEventType, data: Record<string, unknown>) {
    const now = this.ports.clock.now();
    const event: WebhookEvent = { id: this.ports.random.id("evt"), type, created: Math.floor(now.getTime() / 1000), livemode: false, data };
    const o: Outbox = { id: event.id, merchantId, event, attempts: 0, nextAt: now, status: "pending" };
    await this.outbox.appendOutbox([o]);
    this.cfg.onEvent?.(merchantId, type, data);
  }
}
