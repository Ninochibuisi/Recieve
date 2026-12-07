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
  /** Adds the deltas atomically; false (and no change) if either side would go below zero. */
  adjust(merchantId: string, chain: ChainId, token: string, symbol: string, dAvailable: bigint, dReserved: bigint): Promise<boolean>;
  /** Credits once per key; false if this key was already credited. */
  creditOnce(key: string, merchantId: string, chain: ChainId, token: string, symbol: string, amount: bigint): Promise<boolean>;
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
  private credits = new Set<string>();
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
  async adjust(merchantId: string, chain: ChainId, token: string, symbol: string, dA: bigint, dR: bigint) {
    const k = `${merchantId}|${chain}|${token.toLowerCase()}`;
    const cur = this.bal.get(k) ?? { chain, token, symbol, available: 0n, reserved: 0n };
    const next = { ...cur, available: cur.available + dA, reserved: cur.reserved + dR };
    if (next.available < 0n || next.reserved < 0n) return false;
    this.bal.set(k, next);
    return true;
  }
  async creditOnce(key: string, merchantId: string, chain: ChainId, token: string, symbol: string, amount: bigint) {
    if (this.credits.has(key)) return false;
    this.credits.add(key);
    await this.adjust(merchantId, chain, token, symbol, amount, 0n);
    return true;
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
create table if not exists recieve_topups (chain_key text primary key, merchant_id text not null, sealed text not null);
create table if not exists recieve_approval_keys (merchant_id text primary key, hash text not null);
create table if not exists recieve_payout_idem (key text primary key, value text not null)
`;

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
  async adjust(merchantId: string, chain: ChainId, token: string, symbol: string, dA: bigint, dR: bigint) {
    // A guarded update: applies only while both sides stay non-negative, in one statement.
    // (An insert-or-update can't do this: Postgres checks the proposed new row's
    // constraints before it notices the existing row, so any debit would be refused.)
    const r = await this.db.query(
      `update recieve_balances set available = available + $4::numeric, reserved = reserved + $5::numeric
        where merchant_id = $1 and chain = $2 and token = $3 and available + $4::numeric >= 0 and reserved + $5::numeric >= 0`,
      [merchantId, chain, token.toLowerCase(), dA.toString(), dR.toString()],
    );
    if ((r.affectedRows ?? r.rowCount ?? 0) === 1) return true;
    if (dA < 0n || dR < 0n) return false; // a debit against a missing or short balance
    await this.db.query(
      `insert into recieve_balances (merchant_id, chain, token, symbol, available, reserved) values ($1, $2, $3, $4, $5::numeric, $6::numeric)
       on conflict (merchant_id, chain, token) do update set available = recieve_balances.available + $5::numeric, reserved = recieve_balances.reserved + $6::numeric`,
      [merchantId, chain, token.toLowerCase(), symbol, dA.toString(), dR.toString()],
    );
    return true;
  }
  async creditOnce(key: string, merchantId: string, chain: ChainId, token: string, symbol: string, amount: bigint) {
    return this.db.transaction(async (tx) => {
      const r = await tx.query(`insert into recieve_credits (key, merchant_id, amount) values ($1, $2, $3::numeric) on conflict (key) do nothing`, [this.sealer.tag(key), merchantId, amount.toString()]);
      if ((r.affectedRows ?? r.rowCount ?? 0) !== 1) return false;
      await tx.query(
        `insert into recieve_balances (merchant_id, chain, token, symbol, available, reserved) values ($1, $2, $3, $4, $5::numeric, 0)
         on conflict (merchant_id, chain, token) do update set available = recieve_balances.available + $5::numeric`,
        [merchantId, chain, token.toLowerCase(), symbol, amount.toString()],
      );
      return true;
    });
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
};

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
    const fresh = await this.store.creditOnce(`${chain}:${t.txHash.toLowerCase()}:${t.logIndex}`, merchantId, chain, token.address, token.symbol, t.amount);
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
    if (!(await this.store.adjust(m.id, dest.chain, token.address, token.symbol, -amount, amount))) throw new EngineError("INVALID_REQUEST", "not enough available balance");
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
      status: cents >= this.cfg.approvalAboveCents ? "pending_approval" : "queued",
      createdAt: now,
      ...(requestedBy ? { requestedBy } : {}),
      hashes: [],
      attempts: 0,
      transfers: [],
    };
    await this.store.savePayout(p, null);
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
    await this.store.adjust(p.merchantId, p.chain, p.token, p.symbol, p.amount, -p.amount);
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
            if (p.attempts >= this.cfg.maxSignerAttempts) await this.fail(p);
          }
          await this.store.savePayout(p, st.version);
        } else if (p.status === "sent") {
          const hot = this.cfg.hotWallets[p.chain] as string;
          if (evaluateForward(plan, hot, p.hashes, p.transfers) === "settled") {
            p.status = "confirmed";
            await this.store.savePayout(p, st.version);
            await this.store.adjust(p.merchantId, p.chain, p.token, p.symbol, 0n, -p.amount);
            await this.emit(p.merchantId, "payout.sent", { payout_id: p.id, chain: p.chain, to: p.to, amount: p.amount.toString(), symbol: p.symbol, tx_hash: p.hashes[0], reference: p.reference });
          }
        }
      } catch (err) {
        if (!(err instanceof EngineError && err.code === "BUSY")) throw err;
      }
    }
  }

  private async fail(p: Payout) {
    p.status = "failed";
    await this.store.adjust(p.merchantId, p.chain, p.token, p.symbol, p.amount, -p.amount);
    await this.emit(p.merchantId, "payout.failed", { payout_id: p.id, reason: "the payout could not be sent; the amount is back in your balance", reference: p.reference });
  }

  private async emit(merchantId: string, type: WebhookEventType, data: Record<string, unknown>) {
    const now = this.ports.clock.now();
    const event: WebhookEvent = { id: this.ports.random.id("evt"), type, created: Math.floor(now.getTime() / 1000), livemode: false, data };
    const o: Outbox = { id: event.id, merchantId, event, attempts: 0, nextAt: now, status: "pending" };
    await this.outbox.appendOutbox([o]);
  }
}
