/**
 * Recievr's own revenue: the fee each settled payment earned, and where it sits.
 *
 * - Wallet payments (the router) and address payments through a one-time
 *   forwarder pay the fee on chain, in the same transaction, straight to the
 *   treasury fixed in the contract. Those are recorded as already in the
 *   treasury.
 * - Address payments on the older path leave the fee behind in the wallet the
 *   merchant was paid from. Those are recorded as held, and moved to the
 *   treasury in one transfer per wallet and coin once they are worth it.
 *
 * Only fees from payments the chain confirmed are counted (a session reaches
 * "settled" only after its payout to the merchant is deep enough), and a move
 * to the treasury counts as done only when the chain shows it at depth. A move
 * goes through the same signer, so the stop switch holds it like any payout.
 * Nothing here touches merchant balances: the amounts are exactly the fees
 * already left over after each merchant was paid.
 */
import { evaluateForward, findVerified, isSignerPending, sameAddress, type ChainId, type ChainTransfer, type ForwardPlan, type SignerPort } from "@recievr/core";
import type { Session } from "./engine.js";
import { decode, encode, PLAIN, type EngineStore, type Sealer, type SqlClient } from "./store.js";

export type Earning = {
  sessionId: string;
  merchantId: string;
  chain: ChainId;
  token: string;
  symbol: string;
  decimals: number;
  amount: bigint;
  /** treasury: paid there on chain with the payment. wallet: left in `from`, to be moved. */
  held: "treasury" | "wallet";
  from?: string;
  vault?: number;
  at: Date;
  /** The move that took it to the treasury, once one did. */
  sweep?: string;
};

export type Sweep = {
  id: string;
  chain: ChainId;
  token: string;
  symbol: string;
  decimals: number;
  from: string;
  vault?: number;
  to: string;
  amount: bigint;
  sessions: string[];
  status: "planned" | "sent" | "confirmed" | "failed";
  hashes: string[];
  attempts: number;
  createdAt: Date;
  failure?: string;
};

/** The fee a settled session earned, or null if it earned none (or isn't settled). */
export function earningOf(s: Session, hotWallets: Partial<Record<ChainId, string>>): Omit<Earning, "at"> | null {
  // Card money goes straight to the business; Recievr takes nothing from it.
  if (s.state !== "settled" || s.card?.paid) return null;
  const tok = s.settlementToken;
  const base = { sessionId: s.id, merchantId: s.merchantId };
  // A protected payment: the contract kept the fee, and can only send it to the treasury.
  if (s.hold?.facts) return s.hold.facts.fee ? { ...base, chain: tok.chain, token: tok.address, symbol: tok.symbol, decimals: tok.decimals, amount: s.hold.facts.fee, held: "treasury" } : null;
  // Wallet payment through the router: the event names the fee the contract sent to the treasury.
  if (s.payment && s.routerEvents.length) {
    const ev = s.routerEvents.find((e) => e.txHash.toLowerCase() === s.payment?.txHash.toLowerCase() && e.canonical && e.succeeded);
    if (!ev || ev.feeAmount <= 0n) return null;
    const t = findVerified(ev.chain, ev.token) ?? (sameAddress(ev.chain, ev.token, tok.address) ? tok : undefined);
    if (!t) return null;
    return { ...base, chain: ev.chain, token: t.address, symbol: t.symbol, decimals: t.decimals, amount: ev.feeAmount, held: "treasury" };
  }
  // A one-time forwarder: what it sent anywhere but the merchant, in our pushes, went to the treasury.
  if (s.tunnel) {
    const t = s.tunnel;
    const ours = new Set((s.conversion?.hashes ?? []).map((h) => h.toLowerCase()));
    const forwarder = s.quote?.depositAddress;
    if (!forwarder) return null;
    const fee = t.transfers
      .filter((x) => ours.has(x.txHash.toLowerCase()) && x.canonical && x.succeeded && sameAddress(t.chain, x.token, t.intent.token) && sameAddress(t.chain, x.from, forwarder) && !sameAddress(t.chain, x.to, t.intent.merchant))
      .reduce((a, x) => a + x.amount, 0n);
    if (fee <= 0n) return null;
    const tk = findVerified(t.chain, t.intent.token) ?? tok;
    return { ...base, chain: t.chain, token: tk.address, symbol: tk.symbol, decimals: tk.decimals, amount: fee, held: "treasury" };
  }
  // The older address path: the fee stayed in the wallet the merchant was paid from.
  const plan = s.forward?.plan;
  if (plan) {
    const fee = s.forward?.batch?.fee ?? plan.feeAmount;
    const from = plan.from ?? hotWallets[plan.chain];
    if (fee <= 0n || !from) return null;
    const tk = findVerified(plan.chain, plan.token) ?? tok;
    return { ...base, chain: plan.chain, token: tk.address, symbol: tk.symbol, decimals: tk.decimals, amount: fee, held: "wallet", from, ...(plan.vault !== undefined ? { vault: plan.vault } : {}) };
  }
  return null;
}

export interface RevenueStore {
  /** Records an earning once per session. False if it was already there. */
  putEarning(e: Earning): Promise<boolean>;
  /** Wallet-held earnings not yet moved, oldest first. */
  unswept(limit: number): Promise<Earning[]>;
  /** Every earning from `since`, for the report. */
  earningsSince(since: Date, limit: number): Promise<Earning[]>;
  /** Saves a new move and ties `sessions` to it, all or nothing: false if any of them is already tied to one. */
  claim(s: Sweep): Promise<boolean>;
  /** Saves a move's progress (optimistic on version). */
  saveSweep(s: Sweep, version: number): Promise<boolean>;
  /** A failed move gives its earnings back, so a later one can take them. */
  release(s: Sweep): Promise<void>;
  openSweeps(): Promise<{ value: Sweep; version: number }[]>;
  sweeps(limit: number): Promise<Sweep[]>;
  getCursor(): Promise<{ at: number; id: string } | null>;
  setCursor(c: { at: number; id: string }): Promise<void>;
}

export class MemoryRevenueStore implements RevenueStore {
  private earnings = new Map<string, string>();
  private moves = new Map<string, { data: string; version: number }>();
  private cursor: { at: number; id: string } | null = null;
  async putEarning(e: Earning) {
    if (this.earnings.has(e.sessionId)) return false;
    this.earnings.set(e.sessionId, encode(e));
    return true;
  }
  private all() {
    return [...this.earnings.values()].map((x) => decode<Earning>(x)).sort((a, b) => a.at.getTime() - b.at.getTime());
  }
  async unswept(limit: number) {
    return this.all().filter((e) => e.held === "wallet" && !e.sweep).slice(0, limit);
  }
  async earningsSince(since: Date, limit: number) {
    return this.all().filter((e) => e.at >= since).slice(0, limit);
  }
  async claim(s: Sweep) {
    const rows = s.sessions.map((id) => this.earnings.get(id)).map((x) => (x ? decode<Earning>(x) : null));
    if (rows.some((e) => !e || e.sweep || e.held !== "wallet")) return false;
    for (const e of rows as Earning[]) this.earnings.set(e.sessionId, encode({ ...e, sweep: s.id }));
    this.moves.set(s.id, { data: encode(s), version: 1 });
    return true;
  }
  async saveSweep(s: Sweep, version: number) {
    const cur = this.moves.get(s.id);
    if (!cur || cur.version !== version) return false;
    this.moves.set(s.id, { data: encode(s), version: version + 1 });
    return true;
  }
  async release(s: Sweep) {
    for (const id of s.sessions) {
      const raw = this.earnings.get(id);
      if (!raw) continue;
      const e = decode<Earning>(raw);
      if (e.sweep === s.id) this.earnings.set(id, encode({ ...e, sweep: undefined }));
    }
  }
  async openSweeps() {
    return [...this.moves.values()].map((r) => ({ value: decode<Sweep>(r.data), version: r.version })).filter((x) => x.value.status === "planned" || x.value.status === "sent");
  }
  async sweeps(limit: number) {
    return [...this.moves.values()].map((r) => decode<Sweep>(r.data)).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, limit);
  }
  async getCursor() {
    return this.cursor;
  }
  async setCursor(c: { at: number; id: string }) {
    this.cursor = c;
  }
}

/** Records are sealed to their rows; the lookup columns hold only ids, the held/moved flags and times. */
export class SqlRevenueStore implements RevenueStore {
  constructor(
    private readonly db: SqlClient,
    private readonly sealer: Sealer = PLAIN,
  ) {}
  async migrate() {
    await this.db.query(`create table if not exists recievr_revenue (session_id text primary key, wallet boolean not null, sweep_id text, at timestamptz not null, sealed text not null)`);
    await this.db.query(`create index if not exists recievr_revenue_unswept on recievr_revenue (at) where wallet and sweep_id is null`);
    await this.db.query(`create table if not exists recievr_revenue_sweeps (id text primary key, open boolean not null, version integer not null, created_at timestamptz not null, sealed text not null)`);
    await this.db.query(`create table if not exists recievr_revenue_cursor (name text primary key, sealed text not null)`);
  }
  private earning(row: { session_id: string; sweep_id: string | null; sealed: string }): Earning {
    const e = decode<Earning>(this.sealer.open(row.sealed, `revenue:${row.session_id}`));
    return { ...e, ...(row.sweep_id ? { sweep: row.sweep_id } : {}) };
  }
  async putEarning(e: Earning) {
    const { sweep: _s, ...rest } = e;
    const r = await this.db.query(`insert into recievr_revenue (session_id, wallet, sweep_id, at, sealed) values ($1, $2, null, $3, $4) on conflict (session_id) do nothing`, [
      e.sessionId,
      e.held === "wallet",
      e.at.toISOString(),
      this.sealer.seal(encode(rest), `revenue:${e.sessionId}`),
    ]);
    return (r.affectedRows ?? r.rowCount ?? 0) === 1;
  }
  async unswept(limit: number) {
    const r = await this.db.query<{ session_id: string; sweep_id: string | null; sealed: string }>(`select session_id, sweep_id, sealed from recievr_revenue where wallet and sweep_id is null order by at limit $1`, [limit]);
    return r.rows.map((x) => this.earning(x));
  }
  async earningsSince(since: Date, limit: number) {
    const r = await this.db.query<{ session_id: string; sweep_id: string | null; sealed: string }>(`select session_id, sweep_id, sealed from recievr_revenue where at >= $1 order by at limit $2`, [since.toISOString(), limit]);
    return r.rows.map((x) => this.earning(x));
  }
  async claim(s: Sweep) {
    try {
      await this.db.transaction(async (tx) => {
        const r = await tx.query(`update recievr_revenue set sweep_id = $1 where session_id = any($2::text[]) and wallet and sweep_id is null`, [s.id, s.sessions]);
        if ((r.affectedRows ?? r.rowCount ?? 0) !== s.sessions.length) throw new Error("taken");
        await tx.query(`insert into recievr_revenue_sweeps (id, open, version, created_at, sealed) values ($1, true, 1, $2, $3)`, [s.id, s.createdAt.toISOString(), this.sealer.seal(encode(s), `sweep:${s.id}`)]);
      });
      return true;
    } catch (err) {
      if ((err as Error).message === "taken") return false;
      throw err;
    }
  }
  async saveSweep(s: Sweep, version: number) {
    const r = await this.db.query(`update recievr_revenue_sweeps set version = $2, open = $3, sealed = $4 where id = $1 and version = $5`, [
      s.id,
      version + 1,
      s.status === "planned" || s.status === "sent",
      this.sealer.seal(encode(s), `sweep:${s.id}`),
      version,
    ]);
    return (r.affectedRows ?? r.rowCount ?? 0) === 1;
  }
  async release(s: Sweep) {
    await this.db.query(`update recievr_revenue set sweep_id = null where sweep_id = $1`, [s.id]);
  }
  async openSweeps() {
    const r = await this.db.query<{ id: string; version: number; sealed: string }>(`select id, version, sealed from recievr_revenue_sweeps where open order by created_at`);
    return r.rows.map((x) => ({ value: decode<Sweep>(this.sealer.open(x.sealed, `sweep:${x.id}`)), version: Number(x.version) }));
  }
  async sweeps(limit: number) {
    const r = await this.db.query<{ id: string; sealed: string }>(`select id, sealed from recievr_revenue_sweeps order by created_at desc limit $1`, [limit]);
    return r.rows.map((x) => decode<Sweep>(this.sealer.open(x.sealed, `sweep:${x.id}`)));
  }
  async getCursor() {
    const r = await this.db.query<{ sealed: string }>(`select sealed from recievr_revenue_cursor where name = 'settled'`);
    return r.rows[0] ? (JSON.parse(this.sealer.open(r.rows[0].sealed, "revenue-cursor")) as { at: number; id: string }) : null;
  }
  async setCursor(c: { at: number; id: string }) {
    await this.db.query(`insert into recievr_revenue_cursor (name, sealed) values ('settled', $1) on conflict (name) do update set sealed = excluded.sealed`, [this.sealer.seal(JSON.stringify(c), "revenue-cursor")]);
  }
}

export type RevenueConfig = {
  /** Where Recievr's fees go, per chain. A chain without one keeps its fees where they are. */
  treasuries: Partial<Record<ChainId, string>>;
  hotWallets: Partial<Record<ChainId, string>>;
  /** Fees held in one wallet move once they reach this many whole dollars (settlement coins are dollar coins). */
  minimumDollars: number;
  maxSignerAttempts: number;
  now: () => Date;
  id: () => string;
  /** Reads what a transaction moved, from the chain. */
  lookup: (chain: ChainId, txHash: string) => Promise<ChainTransfer[]>;
  onFailed?: (s: Sweep) => void;
};

export type RevenueReport = {
  since: Date;
  totals: { chain: ChainId; symbol: string; decimals: number; inTreasury: bigint; heldInWallets: bigint; moving: bigint }[];
  payments: number;
};

export type SweepPlan = { chain: ChainId; symbol: string; decimals: number; token: string; from: string; vault?: number; to: string; amount: bigint; payments: number; sample: string[] };

export class RevenueService {
  constructor(
    private readonly engineStore: EngineStore,
    private readonly store: RevenueStore,
    private readonly signer: SignerPort,
    private readonly cfg: RevenueConfig,
  ) {
    for (const [c, t] of Object.entries(cfg.treasuries)) {
      const hot = cfg.hotWallets[c as ChainId];
      if (hot && sameAddress(c as ChainId, hot, t)) throw new Error(`the treasury on ${c} can't be the hot wallet: fees would never leave it`);
    }
  }

  /** Records the fee of every payment settled since the last run. Safe to run again: each payment counts once. */
  async sync(batch = 500): Promise<number> {
    let added = 0;
    let cursor = await this.store.getCursor();
    for (;;) {
      const page = await this.engineStore.settledSince(cursor, batch);
      for (const id of page.ids) {
        const st = await this.engineStore.getSession(id);
        if (!st) continue;
        const e = earningOf(st.value, this.cfg.hotWallets);
        if (e && (await this.store.putEarning({ ...e, at: st.value.history.at(-1)?.at ?? this.cfg.now() }))) added++;
      }
      if (page.next) await this.store.setCursor(page.next);
      if (page.ids.length < batch || !page.next) return added;
      cursor = page.next;
    }
  }

  async report(since: Date): Promise<RevenueReport> {
    const rows = await this.store.earningsSince(since, 1_000_000);
    const open = new Set((await this.store.openSweeps()).map((x) => x.value.id));
    const by = new Map<string, RevenueReport["totals"][number]>();
    for (const e of rows) {
      const k = `${e.chain}:${e.token.toLowerCase()}`;
      const t = by.get(k) ?? { chain: e.chain, symbol: e.symbol, decimals: e.decimals, inTreasury: 0n, heldInWallets: 0n, moving: 0n };
      if (e.held === "treasury" || (e.sweep && !open.has(e.sweep))) t.inTreasury += e.amount;
      else if (e.sweep) t.moving += e.amount;
      else t.heldInWallets += e.amount;
      by.set(k, t);
    }
    return { since, totals: [...by.values()], payments: rows.length };
  }

  /** What a sweep would move now: one transfer per wallet and coin, only where a treasury is set and the minimum is reached. */
  async plan(): Promise<{ moves: SweepPlan[]; waiting: SweepPlan[]; noTreasury: string[] }> {
    const groups = new Map<string, { e: Earning[] }>();
    for (const e of await this.store.unswept(100_000)) {
      const k = `${e.chain}|${e.token.toLowerCase()}|${(e.from ?? "").toLowerCase()}|${e.vault ?? ""}`;
      (groups.get(k) ?? groups.set(k, { e: [] }).get(k)!).e.push(e);
    }
    const moves: SweepPlan[] = [];
    const waiting: SweepPlan[] = [];
    const noTreasury = new Set<string>();
    for (const { e } of groups.values()) {
      const first = e[0] as Earning;
      const to = this.cfg.treasuries[first.chain];
      if (!to) {
        noTreasury.add(first.chain);
        continue;
      }
      const amount = e.reduce((a, x) => a + x.amount, 0n);
      const p: SweepPlan = { chain: first.chain, symbol: first.symbol, decimals: first.decimals, token: first.token, from: first.from as string, ...(first.vault !== undefined ? { vault: first.vault } : {}), to, amount, payments: e.length, sample: e.slice(0, 3).map((x) => x.sessionId) };
      (amount >= BigInt(this.cfg.minimumDollars) * 10n ** BigInt(first.decimals) ? moves : waiting).push(p);
    }
    return { moves, waiting, noTreasury: [...noTreasury] };
  }

  /** Starts the planned moves. Each takes its earnings all or nothing, so two runs can't move the same fee twice. */
  async start(): Promise<Sweep[]> {
    const started: Sweep[] = [];
    const { moves } = await this.plan();
    for (const p of moves) {
      const sessions = (await this.store.unswept(100_000))
        .filter((e) => e.chain === p.chain && sameAddress(p.chain, e.token, p.token) && sameAddress(p.chain, e.from ?? "", p.from) && (e.vault ?? null) === (p.vault ?? null))
        .map((e) => e.sessionId);
      const s: Sweep = { id: this.cfg.id(), chain: p.chain, token: p.token, symbol: p.symbol, decimals: p.decimals, from: p.from, ...(p.vault !== undefined ? { vault: p.vault } : {}), to: p.to, amount: p.amount, sessions, status: "planned", hashes: [], attempts: 0, createdAt: this.cfg.now() };
      if (await this.store.claim(s)) started.push(s);
    }
    return started;
  }

  private planOf(s: Sweep): ForwardPlan {
    const hot = this.cfg.hotWallets[s.chain];
    return { idempotencyKey: `revenue:${s.id}`, chain: s.chain, token: s.token, to: s.to, merchantAmount: s.amount, feeAmount: 0n, ...(hot && sameAddress(s.chain, hot, s.from) ? {} : { from: s.from }), ...(s.vault !== undefined ? { vault: s.vault } : {}) };
  }

  /** Sends planned moves and confirms sent ones from the chain. */
  async tick(): Promise<void> {
    for (const { value: s, version } of await this.store.openSweeps()) {
      const plan = this.planOf(s);
      if (s.status === "planned") {
        try {
          const { txHash } = await this.signer.forward(plan);
          s.hashes.push(txHash);
          s.status = "sent";
          delete s.failure;
        } catch (err) {
          s.failure = err instanceof Error ? err.message.slice(0, 200) : "signer error";
          if (!isSignerPending(err)) s.attempts++;
          if (s.attempts >= this.cfg.maxSignerAttempts) s.status = "failed";
        }
        if (!(await this.store.saveSweep(s, version))) continue;
        if (s.status === "failed") {
          await this.store.release(s);
          this.cfg.onFailed?.(s);
        }
      } else if (s.status === "sent") {
        const seen: ChainTransfer[] = [];
        for (const h of s.hashes) seen.push(...(await this.cfg.lookup(s.chain, h).catch(() => [])));
        if (evaluateForward(plan, s.from, s.hashes, seen) === "settled") {
          s.status = "confirmed";
          await this.store.saveSweep(s, version);
        }
      }
    }
  }

  /** Whole units for people: 12345678n with 6 decimals reads "12.35". */
  static amount(v: bigint, decimals: number): string {
    const unit = 10n ** BigInt(decimals);
    const cents = (v * 100n + unit / 2n) / unit;
    return `${(cents / 100n).toLocaleString("en-US")}.${(cents % 100n).toString().padStart(2, "0")}`;
  }
}
