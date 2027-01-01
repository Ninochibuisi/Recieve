/**
 * Where the engine keeps its state.
 *
 * Two rules make this safe with several engine workers:
 *  - Optimistic locking. Every session row has a version. A save says which
 *    version it read; if someone else saved first, the save is refused
 *    (ConflictError) and the caller reloads and retries. Two workers can
 *    never both advance the same payment from the same state.
 *  - Transactional outbox. Webhook events are written in the same
 *    transaction as the session change that caused them, so an event is
 *    never lost and never sent for a change that didn't commit.
 *
 * MemoryStore backs tests; SqlStore runs on Postgres (and PGlite in tests).
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import type { IdempotencyRecord, WebhookEvent } from "@recievr/core";
import { needsPerson, type Merchant, type Session } from "./engine.js";
import type { StoredImage } from "./offers.js";

export type Outbox = {
  id: string;
  merchantId: string;
  event: WebhookEvent;
  attempts: number;
  nextAt: Date;
  /** skipped: the project turned this event type off, so it wasn't sent. "Send again" still sends it. */
  status: "pending" | "delivered" | "dead" | "skipped";
  lastError?: string;
  /** Sent again by hand, so it goes even if the project turned its type off. */
  manual?: boolean;
  /** A made-up event a developer asked for from the dashboard, in test mode only. */
  sample?: boolean;
  /** A customer's emailed receipt, not a webhook: never shown to the merchant. The address is wiped once it's sent or given up. */
  receipt?: { to: string };
};

export type Stored<T> = { value: T; version: number };

export class ConflictError extends Error {
  constructor(id: string) {
    super(`session ${id} was changed by someone else`);
    this.name = "ConflictError";
  }
}

export interface EngineStore {
  /** Writes the whole record: for a new one. To change one, use updateMerchant, or another change can be lost. */
  putMerchant(m: Merchant): Promise<void>;
  /** Reads the record as it stands, changes it and saves it, with nothing in between. Returns what was saved. */
  updateMerchant(id: string, change: (now: Merchant) => Merchant): Promise<Merchant>;
  getMerchant(id: string): Promise<Merchant | null>;
  listMerchants(): Promise<Merchant[]>;
  merchantByKeyId(keyId: string): Promise<Merchant | null>;

  /** version null inserts; otherwise updates only if the row is still at that version. */
  saveSession(s: Session, version: number | null, events: Outbox[]): Promise<number>;
  getSession(id: string): Promise<Stored<Session> | null>;
  sessionIdBy(index: "client_token" | "ref" | "deposit", key: string): Promise<string | null>;
  /** A merchant's most recent sessions, newest first. */
  sessionsFor(merchantId: string, limit: number): Promise<Session[]>;
  /** Sessions that are not settled or refunded. */
  openSessionIds(limit: number): Promise<string[]>;
  /** Settled sessions changed after `after` (exclusive), oldest change first, with the position to read on from. */
  settledSince(after: { at: number; id: string } | null, limit: number): Promise<{ ids: string[]; next: { at: number; id: string } | null }>;
  /** "chain:address" deposit keys of sessions still waiting for or confirming a payment. */
  /** Deposit addresses still watched. Closed checkouts that ended before `retireBefore` are retired. */
  watchedDepositKeys(retireBefore?: Date): Promise<string[]>;

  /** Sessions with a customer report a person still has to look at, most recently changed first. */
  attentionIds(limit: number): Promise<string[]>;

  /** Where a chain watcher had read up to, so a restart carries on instead of starting near the head. */
  getCursor(name: string): Promise<number | null>;
  setCursor(name: string, block: number): Promise<void>;

  getIdempotency(key: string): Promise<IdempotencyRecord | null>;
  putIdempotency(key: string, rec: IdempotencyRecord): Promise<void>;

  /**
   * Atomically claims due events for this worker: each claimed row's next
   * attempt moves `leaseMs` into the future in the same step, so another
   * worker can't take it. If this worker dies mid-send, the lease runs out
   * and the event is retried (delivery is at least once; merchants
   * de-duplicate on the event id).
   */
  claimOutbox(now: Date, limit: number, leaseMs: number): Promise<Outbox[]>;
  /** Events not tied to a session change (payouts, balance credits). */
  appendOutbox(events: Outbox[]): Promise<void>;
  updateOutbox(o: Outbox): Promise<void>;
  outboxFor(merchantId: string): Promise<Outbox[]>;

  /** One call to the merchant API, kept REQUEST_LOG_DAYS so a developer can see what their server sent. */
  logRequest(e: ApiRequestEntry): Promise<void>;
  /** A project's most recent API calls, newest first. */
  requestsFor(merchantId: string, limit: number): Promise<ApiRequestEntry[]>;

  /** Photos and logos on public pages. */
  putImage(i: StoredImage): Promise<void>;
  getImage(id: string): Promise<StoredImage | null>;
  /** A project's pictures, without the pictures themselves. */
  imagesFor(merchantId: string): Promise<{ id: string; createdAt: Date }[]>;
  deleteImages(merchantId: string, ids: string[]): Promise<void>;
}

/** How long the API request log keeps a call. */
export const REQUEST_LOG_DAYS = 30;

export interface ApiRequestEntry {
  id: string;
  merchantId: string;
  at: Date;
  method: string;
  /** The path only. Query strings and bodies are never kept. */
  path: string;
  status: number;
  ms: number;
  key: { kind: "secret" | "restricted"; keyId: string };
  requestId: string;
}

/* ---------- codec: JSON that keeps bigint and Date exact ---------- */

export function encode(v: unknown): string {
  return JSON.stringify(v, function (this: Record<string, unknown>, key, value) {
    const raw = this[key];
    if (typeof raw === "bigint") return { $b: raw.toString() };
    if (raw instanceof Date) return { $d: raw.toISOString() };
    return value;
  });
}

export function decode<T>(text: string): T {
  return JSON.parse(text, (_k, v) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const keys = Object.keys(v);
      if (keys.length === 1 && keys[0] === "$b" && typeof v.$b === "string" && /^-?\d+$/.test(v.$b)) return BigInt(v.$b);
      if (keys.length === 1 && keys[0] === "$d" && typeof v.$d === "string") return new Date(v.$d);
    }
    return v;
  }) as T;
}

/** Index keys a session is found by. */
export function sessionIndexes(s: Session): { client_token: string; ref: string; deposit: string | null } {
  return { client_token: s.clientTokenHash, ref: s.ref, deposit: s.depositKey ?? null };
}

const TERMINAL = new Set(["settled", "refunded"]);

/* ---------- in memory ---------- */

export class MemoryStore implements EngineStore {
  private merchants = new Map<string, string>();
  private keyIndex = new Map<string, string>();
  private sessions = new Map<string, { data: string; version: number; state: string; at: number }>();
  private tick = 0;
  private indexes = new Map<string, string>();
  private idem = new Map<string, string>();
  private outbox = new Map<string, string>();
  private requests: ApiRequestEntry[] = [];

  async putMerchant(m: Merchant) {
    for (const [k, id] of this.keyIndex) if (id === m.id) this.keyIndex.delete(k);
    this.merchants.set(m.id, encode(m));
    this.keyIndex.set(m.apiKey.keyId, m.id);
  }
  async updateMerchant(id: string, change: (now: Merchant) => Merchant) {
    const t = this.merchants.get(id);
    if (!t) throw new Error("no such merchant");
    const next = change(decode<Merchant>(t));
    await this.putMerchant(next);
    return next;
  }
  async getMerchant(id: string) {
    const t = this.merchants.get(id);
    return t ? decode<Merchant>(t) : null;
  }
  async merchantByKeyId(keyId: string) {
    const id = this.keyIndex.get(keyId);
    return id ? this.getMerchant(id) : null;
  }
  async listMerchants() {
    return [...this.merchants.values()].map((t) => decode<Merchant>(t));
  }
  async sessionsFor(merchantId: string, limit: number) {
    return [...this.sessions.values()].map((r) => decode<Session>(r.data)).filter((x) => x.merchantId === merchantId).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, limit);
  }

  async saveSession(s: Session, version: number | null, events: Outbox[]) {
    const cur = this.sessions.get(s.id);
    if (version === null ? cur !== undefined : cur?.version !== version) throw new ConflictError(s.id);
    const next = (version ?? 0) + 1;
    for (const [kind, key] of Object.entries(sessionIndexes(s))) {
      if (!key) continue;
      const owner = this.indexes.get(`${kind}:${key}`);
      if (owner && owner !== s.id) throw new Error(`${kind} already belongs to another session`);
    }
    this.sessions.set(s.id, { data: encode(s), version: next, state: s.state, at: Math.max(Date.now(), ++this.tick) });
    for (const [kind, key] of Object.entries(sessionIndexes(s))) if (key) this.indexes.set(`${kind}:${key}`, s.id);
    for (const e of events) this.outbox.set(e.id, encode(e));
    return next;
  }
  async getSession(id: string) {
    const r = this.sessions.get(id);
    return r ? { value: decode<Session>(r.data), version: r.version } : null;
  }
  async sessionIdBy(index: "client_token" | "ref" | "deposit", key: string) {
    return this.indexes.get(`${index}:${key}`) ?? null;
  }
  async watchedDepositKeys(retireBefore?: Date) {
    return [...this.sessions.values()]
      .filter((r) => ["awaiting_payment", "confirming", "expired", "underpaid"].includes(r.state))
      .map((r) => ({ state: r.state, s: decode<Session>(r.data) }))
      .filter(({ state, s }) => stillWatched(state, s, retireBefore))
      .map(({ s }) => s.depositKey)
      .filter((k): k is string => !!k);
  }
  async attentionIds(limit: number) {
    return [...this.sessions.entries()].filter(([, r]) => needsPerson(decode<Session>(r.data))).map(([id]) => id).reverse().slice(0, limit);
  }
  async settledSince(after: { at: number; id: string } | null, limit: number) {
    const rows = [...this.sessions.entries()]
      .filter(([id, r]) => r.state === "settled" && (!after || r.at > after.at || (r.at === after.at && id > after.id)))
      .sort(([ia, a], [ib, b]) => a.at - b.at || (ia < ib ? -1 : 1))
      .slice(0, limit);
    const last = rows.at(-1);
    return { ids: rows.map(([id]) => id), next: last ? { at: last[1].at, id: last[0] } : after };
  }
  async openSessionIds(limit: number) {
    return [...this.sessions.entries()].filter(([, r]) => !TERMINAL.has(r.state)).map(([id]) => id).slice(0, limit);
  }

  private readonly cursors = new Map<string, number>();
  async getCursor(name: string) {
    return this.cursors.get(name) ?? null;
  }
  async setCursor(name: string, block: number) {
    this.cursors.set(name, block);
  }

  async getIdempotency(key: string) {
    const t = this.idem.get(key);
    return t ? decode<IdempotencyRecord>(t) : null;
  }
  async putIdempotency(key: string, rec: IdempotencyRecord) {
    if (!this.idem.has(key)) this.idem.set(key, encode(rec));
  }

  async claimOutbox(now: Date, limit: number, leaseMs: number) {
    const due = [...this.outbox.values()].map((t) => decode<Outbox>(t)).filter((o) => o.status === "pending" && o.nextAt <= now).slice(0, limit);
    for (const o of due) this.outbox.set(o.id, encode({ ...o, nextAt: new Date(now.getTime() + leaseMs) }));
    return due;
  }
  async updateOutbox(o: Outbox) {
    this.outbox.set(o.id, encode(o));
  }
  async appendOutbox(events: Outbox[]) {
    for (const e of events) if (!this.outbox.has(e.id)) this.outbox.set(e.id, encode(e));
  }
  async outboxFor(merchantId: string) {
    return [...this.outbox.values()].map((t) => decode<Outbox>(t)).filter((o) => o.merchantId === merchantId);
  }
  async logRequest(e: ApiRequestEntry) {
    const cutoff = e.at.getTime() - REQUEST_LOG_DAYS * 86_400_000;
    this.requests = [...this.requests.filter((x) => x.at.getTime() >= cutoff), decode<ApiRequestEntry>(encode(e))];
  }
  async requestsFor(merchantId: string, limit: number) {
    return this.requests.filter((x) => x.merchantId === merchantId).reverse().slice(0, limit).map((x) => decode<ApiRequestEntry>(encode(x)));
  }

  private readonly images = new Map<string, StoredImage>();
  async putImage(i: StoredImage) {
    this.images.set(i.id, i);
  }
  async getImage(id: string) {
    return this.images.get(id) ?? null;
  }
  async imagesFor(merchantId: string) {
    return [...this.images.values()].filter((i) => i.merchantId === merchantId).map(({ id, createdAt }) => ({ id, createdAt }));
  }
  async deleteImages(merchantId: string, ids: string[]) {
    for (const id of ids) if (this.images.get(id)?.merchantId === merchantId) this.images.delete(id);
  }
}

/* ---------- encryption at rest ---------- */

/**
 * Encrypts what the database stores (payment records, merchant settings,
 * webhook secrets, events) so a leaked backup or dump shows nothing about
 * the business. AES-256-GCM, a fresh nonce per record, key id in each
 * record so keys can be rotated: new writes use the first key, reads try
 * the one named in the record.
 */
export interface Sealer {
  /**
   * `bind` names where the record lives (table and row). It is authenticated
   * with the record, so a copy moved to another row, or another table, no
   * longer opens: someone who can write to the database still can't swap one
   * merchant's payout address into another's row.
   */
  seal(plain: string, bind?: string): string;
  open(sealed: string, bind?: string): string;
  /**
   * A keyed hash for lookup columns (addresses, idempotency keys), so they can
   * be found by exact value but not read. Stable across key rotation: it uses
   * the oldest key still listed.
   */
  tag(value: string): string;
}

export class AesGcmSealer implements Sealer {
  private readonly keys: Map<string, Buffer>;
  private readonly current: string;
  /** keys: id -> 32-byte key; the first is used for new writes. */
  constructor(keys: [string, Buffer][]) {
    if (keys.length === 0) throw new Error("at least one data key");
    for (const [id, k] of keys) {
      if (k.length !== 32) throw new Error(`data key ${id} must be 32 bytes`);
      if (!/^[A-Za-z0-9_-]{1,16}$/.test(id)) throw new Error("data key ids are 1 to 16 safe characters");
    }
    this.keys = new Map(keys);
    this.current = keys[0]![0];
    this.tagKey = createHmac("sha256", keys[keys.length - 1]![1]).update("recievr lookup tags v1").digest();
  }
  private readonly tagKey: Buffer;
  tag(value: string): string {
    return `t_${createHmac("sha256", this.tagKey).update(value).digest("base64url")}`;
  }
  seal(plain: string, bind?: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.keys.get(this.current)!, iv);
    c.setAAD(Buffer.from(`recievr v1|${bind ?? ""}`, "utf8"));
    const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return JSON.stringify({ $enc: this.current, v: 1, iv: iv.toString("base64"), ct: ct.toString("base64"), tag: c.getAuthTag().toString("base64") });
  }
  open(sealed: string, bind?: string): string {
    let box: { $enc?: unknown; v?: unknown; iv?: unknown; ct?: unknown; tag?: unknown };
    try {
      box = JSON.parse(sealed) as typeof box;
    } catch {
      throw new Error("this record isn't encrypted; refusing to trust it");
    }
    // With encryption on, a record that isn't sealed is one nobody holding the key wrote.
    if (!box || typeof box.$enc !== "string") throw new Error("this record isn't encrypted; refusing to trust it");
    if (typeof box.iv !== "string" || typeof box.ct !== "string" || typeof box.tag !== "string") throw new Error("this record is damaged");
    const key = this.keys.get(box.$enc);
    if (!key) throw new Error(`no data key "${box.$enc}" to read this record`);
    const iv = Buffer.from(box.iv, "base64");
    const tag = Buffer.from(box.tag, "base64");
    if (iv.length !== 12 || tag.length !== 16) throw new Error("this record is damaged");
    const d = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
    if (box.v === 1) d.setAAD(Buffer.from(`recievr v1|${bind ?? ""}`, "utf8"));
    else if (bind !== undefined) throw new Error("this record isn't tied to its place; refusing to trust it");
    d.setAuthTag(tag);
    try {
      return Buffer.concat([d.update(Buffer.from(box.ct, "base64")), d.final()]).toString("utf8");
    } catch {
      throw new Error("this record was changed or moved; refusing to trust it");
    }
  }
}

/** No encryption (tests, local development). */
export const PLAIN: Sealer = {
  tag: (x) => x,
  seal: (x) => x,
  open: (x) => {
    if (x.includes('"$enc"') && typeof (JSON.parse(x) as { $enc?: unknown }).$enc === "string") throw new Error("these records are encrypted: start with the data key (RECIEVR_DATA_KEY)");
    return x;
  },
};

/* ---------- SQL (Postgres) ---------- */

/** The slice of a Postgres client the store needs. Works with `pg` and PGlite. */
export interface SqlClient {
  query<R = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: R[]; affectedRows?: number; rowCount?: number | null }>;
  transaction<T>(fn: (tx: SqlClient) => Promise<T>): Promise<T>;
}

export const SCHEMA = `
create table if not exists recievr_merchants (
  id text primary key,
  key_id text not null unique,
  data jsonb not null
);
create table if not exists recievr_sessions (
  id text primary key,
  merchant_id text not null references recievr_merchants(id),
  state text not null,
  version integer not null,
  client_token_hash text not null unique,
  ref text not null unique,
  deposit_key text unique,
  data jsonb not null,
  updated_at timestamptz not null default now()
);
create index if not exists recievr_sessions_open on recievr_sessions (updated_at) where state not in ('settled', 'refunded');
alter table recievr_sessions add column if not exists attention boolean not null default false;
create index if not exists recievr_sessions_attention on recievr_sessions (updated_at) where attention;
create index if not exists recievr_sessions_settled on recievr_sessions (updated_at) where state = 'settled';
create table if not exists recievr_idempotency (
  key text primary key,
  data jsonb not null,
  created_at timestamptz not null default now()
);
create table if not exists recievr_outbox (
  id text primary key,
  merchant_id text not null,
  status text not null,
  next_at timestamptz not null,
  data jsonb not null
);
create index if not exists recievr_outbox_due on recievr_outbox (next_at) where status = 'pending';
create table if not exists recievr_cursors (
  name text primary key,
  block bigint not null
);
create table if not exists recievr_requests (
  id text primary key,
  merchant_id text not null,
  at timestamptz not null,
  seq bigserial,
  data jsonb not null
);
create index if not exists recievr_requests_by_merchant on recievr_requests (merchant_id, at desc, seq desc);
create index if not exists recievr_requests_at on recievr_requests (at);
create table if not exists recievr_images (
  id text primary key,
  merchant_id text not null references recievr_merchants(id),
  data bytea not null,
  created_at timestamptz not null
);
create index if not exists recievr_images_by_merchant on recievr_images (merchant_id);
`;

const affected = (r: { affectedRows?: number; rowCount?: number | null }) => r.affectedRows ?? r.rowCount ?? 0;

export class SqlStore implements EngineStore {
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
  private dk(s: Session): string | null {
    return s.depositKey ? this.sealer.tag(s.depositKey) : null;
  }

  async migrate(): Promise<void> {
    for (const stmt of SCHEMA.split(";").map((x) => x.trim()).filter(Boolean)) await this.db.query(stmt);
  }

  async putMerchant(m: Merchant) {
    await this.db.query(`insert into recievr_merchants (id, key_id, data) values ($1, $2, $3::jsonb) on conflict (id) do update set key_id = excluded.key_id, data = excluded.data`, [m.id, m.apiKey.keyId, this.box(m, `merchant:${m.id}:${m.apiKey.keyId}`)]);
  }
  async updateMerchant(id: string, change: (now: Merchant) => Merchant) {
    return this.db.transaction(async (tx) => {
      const row = (await tx.query<{ key_id: string; data: string }>(`select key_id, data::text as data from recievr_merchants where id = $1 for update`, [id])).rows[0];
      if (!row) throw new Error("no such merchant");
      const next = change(this.unbox<Merchant>(row.data, `merchant:${id}:${row.key_id}`));
      await tx.query(`update recievr_merchants set key_id = $2, data = $3::jsonb where id = $1`, [id, next.apiKey.keyId, this.box(next, `merchant:${id}:${next.apiKey.keyId}`)]);
      return next;
    });
  }
  async putImage(i: StoredImage) {
    await this.db.query(`insert into recievr_images (id, merchant_id, data, created_at) values ($1, $2, $3, $4)`, [i.id, i.merchantId, Buffer.from(i.data), i.createdAt]);
  }
  async getImage(id: string) {
    const r = (await this.db.query<{ id: string; merchant_id: string; data: Uint8Array; created_at: Date | string }>(`select id, merchant_id, data, created_at from recievr_images where id = $1`, [id])).rows[0];
    return r ? { id: r.id, merchantId: r.merchant_id, data: r.data, createdAt: new Date(r.created_at) } : null;
  }
  async imagesFor(merchantId: string) {
    const r = await this.db.query<{ id: string; created_at: Date | string }>(`select id, created_at from recievr_images where merchant_id = $1`, [merchantId]);
    return r.rows.map((x) => ({ id: x.id, createdAt: new Date(x.created_at) }));
  }
  async deleteImages(merchantId: string, ids: string[]) {
    if (ids.length) await this.db.query(`delete from recievr_images where merchant_id = $1 and id = any($2::text[])`, [merchantId, ids]);
  }

  async getMerchant(id: string) {
    const r = await this.db.query<{ key_id: string; data: unknown }>(`select key_id, data::text as data from recievr_merchants where id = $1`, [id]);
    return r.rows[0] ? this.unbox<Merchant>(r.rows[0].data as string, `merchant:${id}:${r.rows[0].key_id}`) : null;
  }
  async listMerchants() {
    const r = await this.db.query<{ id: string; key_id: string; data: unknown }>(`select id, key_id, data::text as data from recievr_merchants order by id`);
    return r.rows.map((x) => this.unbox<Merchant>(x.data as string, `merchant:${x.id}:${x.key_id}`));
  }
  async sessionsFor(merchantId: string, limit: number) {
    const r = await this.db.query<{ id: string; data: string }>(`select id, data::text as data from recievr_sessions where merchant_id = $1 order by updated_at desc limit $2`, [merchantId, limit]);
    return r.rows.map((x) => this.unbox<Session>(x.data, `session:${merchantId}:${x.id}`));
  }
  async merchantByKeyId(keyId: string) {
    const r = await this.db.query<{ id: string; data: unknown }>(`select id, data::text as data from recievr_merchants where key_id = $1`, [keyId]);
    return r.rows[0] ? this.unbox<Merchant>(r.rows[0].data as string, `merchant:${r.rows[0].id}:${keyId}`) : null;
  }

  async saveSession(s: Session, version: number | null, events: Outbox[]) {
    const ix = sessionIndexes(s);
    return this.db.transaction(async (tx) => {
      let next: number;
      if (version === null) {
        await tx.query(
          `insert into recievr_sessions (id, merchant_id, state, version, client_token_hash, ref, deposit_key, data, attention) values ($1, $2, $3, 1, $4, $5, $6, $7::jsonb, $8)`,
          [s.id, s.merchantId, s.state, ix.client_token, ix.ref, this.dk(s), this.box(s, `session:${s.merchantId}:${s.id}`), needsPerson(s)],
        ).catch((err) => {
          throw /duplicate key/.test(String(err)) ? new ConflictError(s.id) : err;
        });
        next = 1;
      } else {
        const r = await tx.query(
          `update recievr_sessions set state = $3, version = version + 1, deposit_key = $4, data = $5::jsonb, attention = $6, updated_at = now() where id = $1 and version = $2`,
          [s.id, version, s.state, this.dk(s), this.box(s, `session:${s.merchantId}:${s.id}`), needsPerson(s)],
        );
        if (affected(r) !== 1) throw new ConflictError(s.id);
        next = version + 1;
      }
      for (const e of events) {
        await tx.query(`insert into recievr_outbox (id, merchant_id, status, next_at, data) values ($1, $2, $3, $4, $5::jsonb)`, [e.id, e.merchantId, e.status, e.nextAt.toISOString(), this.box(e, `outbox:${e.merchantId}:${e.id}`)]);
      }
      return next;
    });
  }
  async getSession(id: string) {
    const r = await this.db.query<{ merchant_id: string; data: unknown; version: number }>(`select merchant_id, data::text as data, version from recievr_sessions where id = $1`, [id]);
    const row = r.rows[0];
    return row ? { value: this.unbox<Session>(row.data as string, `session:${row.merchant_id}:${id}`), version: Number(row.version) } : null;
  }
  async sessionIdBy(index: "client_token" | "ref" | "deposit", key: string) {
    const col = { client_token: "client_token_hash", ref: "ref", deposit: "deposit_key" }[index];
    const r = await this.db.query<{ id: string }>(`select id from recievr_sessions where ${col} = $1`, [index === "deposit" ? this.sealer.tag(key) : key]);
    return r.rows[0]?.id ?? null;
  }
  async watchedDepositKeys(retireBefore?: Date) {
    // the column only holds keyed hashes; the addresses themselves live inside the encrypted record
    const r = await this.db.query<{ id: string; merchant_id: string; state: string; data: string }>(`select id, merchant_id, state, data::text as data from recievr_sessions where deposit_key is not null and state in ('awaiting_payment', 'confirming', 'expired', 'underpaid')`);
    return r.rows
      .map((x) => ({ state: x.state, s: this.unbox<Session>(x.data, `session:${x.merchant_id}:${x.id}`) }))
      .filter(({ state, s }) => stillWatched(state, s, retireBefore))
      .map(({ s }) => s.depositKey)
      .filter((k): k is string => !!k);
  }
  async attentionIds(limit: number) {
    const r = await this.db.query<{ id: string }>(`select id from recievr_sessions where attention order by updated_at desc limit $1`, [limit]);
    return r.rows.map((x) => x.id);
  }
  async openSessionIds(limit: number) {
    const r = await this.db.query<{ id: string }>(`select id from recievr_sessions where state not in ('settled', 'refunded') order by updated_at limit $1`, [limit]);
    return r.rows.map((x) => x.id);
  }
  async settledSince(after: { at: number; id: string } | null, limit: number) {
    // Rows written in the last minute wait: a transaction that began earlier may still commit with an earlier time.
    // Times are compared to the millisecond, so a row may be read twice but never skipped; readers must be idempotent.
    const r = await this.db.query<{ id: string; at: string }>(
      `select id, ms::text as at from (
         select id, floor(extract(epoch from updated_at) * 1000)::bigint as ms from recievr_sessions
          where state = 'settled' and updated_at < now() - interval '1 minute' and updated_at >= to_timestamp($1::double precision / 1000)
       ) x order by ms, id limit $2`,
      [after?.at ?? 0, limit + 1 + (after ? 1_000 : 0)],
    );
    const rows = r.rows.map((x) => ({ id: x.id, at: Number(x.at) })).filter((x) => !after || x.at > after.at || (x.at === after.at && x.id > after.id)).slice(0, limit);
    const last = rows.at(-1);
    return { ids: rows.map((x) => x.id), next: last ? { at: last.at, id: last.id } : after };
  }

  async getCursor(name: string) {
    const r = await this.db.query<{ block: string | number }>(`select block from recievr_cursors where name = $1`, [name]);
    return r.rows[0] ? Number(r.rows[0].block) : null;
  }
  async setCursor(name: string, block: number) {
    await this.db.query(`insert into recievr_cursors (name, block) values ($1, $2) on conflict (name) do update set block = excluded.block`, [name, block]);
  }

  async getIdempotency(key: string) {
    const tag = this.sealer.tag(key);
    const r = await this.db.query<{ data: unknown }>(`select data::text as data from recievr_idempotency where key = $1`, [tag]);
    return r.rows[0] ? this.unbox<IdempotencyRecord>(r.rows[0].data as string, `idem:${tag}`) : null;
  }
  async putIdempotency(key: string, rec: IdempotencyRecord) {
    await this.db.query(`insert into recievr_idempotency (key, data) values ($1, $2::jsonb) on conflict (key) do nothing`, [this.sealer.tag(key), this.box(rec, `idem:${this.sealer.tag(key)}`)]);
  }

  async claimOutbox(now: Date, limit: number, leaseMs: number) {
    const r = await this.db.query<{ id: string; merchant_id: string; data: unknown }>(
      `update recievr_outbox set next_at = $3
         where id in (select id from recievr_outbox where status = 'pending' and next_at <= $1 order by next_at limit $2 for update skip locked)
       returning id, merchant_id, data::text as data`,
      [now.toISOString(), limit, new Date(now.getTime() + leaseMs).toISOString()],
    );
    return r.rows.map((x) => this.unbox<Outbox>(x.data as string, `outbox:${x.merchant_id}:${x.id}`));
  }
  async appendOutbox(events: Outbox[]) {
    for (const e of events) await this.db.query(`insert into recievr_outbox (id, merchant_id, status, next_at, data) values ($1, $2, $3, $4, $5::jsonb) on conflict (id) do nothing`, [e.id, e.merchantId, e.status, e.nextAt.toISOString(), this.box(e, `outbox:${e.merchantId}:${e.id}`)]);
  }
  async updateOutbox(o: Outbox) {
    await this.db.query(`update recievr_outbox set status = $2, next_at = $3, data = $4::jsonb where id = $1`, [o.id, o.status, o.nextAt.toISOString(), this.box(o, `outbox:${o.merchantId}:${o.id}`)]);
  }
  async outboxFor(merchantId: string) {
    const r = await this.db.query<{ id: string; data: unknown }>(`select id, data::text as data from recievr_outbox where merchant_id = $1 order by next_at`, [merchantId]);
    return r.rows.map((x) => this.unbox<Outbox>(x.data as string, `outbox:${merchantId}:${x.id}`));
  }
  async logRequest(e: ApiRequestEntry) {
    await this.db.query(`insert into recievr_requests (id, merchant_id, at, data) values ($1, $2, $3, $4::jsonb) on conflict (id) do nothing`, [e.id, e.merchantId, e.at.toISOString(), this.box(e, `request:${e.merchantId}:${e.id}`)]);
    // Old calls go as new ones come in, so the table never grows past the window.
    await this.db.query(`delete from recievr_requests where at < $1`, [new Date(e.at.getTime() - REQUEST_LOG_DAYS * 86_400_000).toISOString()]);
  }
  async requestsFor(merchantId: string, limit: number) {
    const r = await this.db.query<{ id: string; data: unknown }>(`select id, data::text as data from recievr_requests where merchant_id = $1 order by at desc, seq desc limit $2`, [merchantId, limit]);
    return r.rows.map((x) => this.unbox<ApiRequestEntry>(x.data as string, `request:${merchantId}:${x.id}`));
  }
}

/** Open checkouts are always watched; closed ones until their late-payment window ends. */
function stillWatched(state: string, s: Session, retireBefore?: Date): boolean {
  if (state === "awaiting_payment" || state === "confirming" || !retireBefore) return true;
  return new Date(s.expiresAt) >= retireBefore;
}
