/** Connections and card payments. Provider keys are sealed like every other record, and never leave this package. */
import { PLAIN, decode, encode, type Sealer, type SqlClient } from "@recievr/engine";

export type Connection = {
  merchantId: string;
  provider: string;
  key: string;
  live: boolean;
  addedAt: Date;
  /** Taken off by the business. The key stays only until payments already open have ended. */
  removed?: true;
  /** The provider turned the key away: not offered until a new one is added. */
  broken?: true;
};

/** One try at paying by card. `told`: the sale knows it was paid, and about refunds and disputes so far. */
export type Attempt = {
  id: string;
  sessionId: string;
  merchantId: string;
  provider: string;
  amountCents: number;
  state: "starting" | "open" | "paid" | "dead";
  createdAt: Date;
  until: Date;
  nextLook: Date;
  ref?: string;
  url?: string;
  paidAt?: Date;
  told?: true;
  refundedCents: number;
  disputed: boolean;
  lookedAt?: Date;
  /** Times it was looked at since it was paid. */
  looks: number;
  /** Paid, but not what we asked for: a person must look. */
  wrong?: string;
};

export const isOpen = (a: Attempt) => a.state === "starting" || a.state === "open" || (a.state === "paid" && !a.told);

export interface CardStore {
  connections(merchantId: string): Promise<Connection[]>;
  putConnection(c: Connection): Promise<void>;
  dropConnection(merchantId: string, provider: string): Promise<void>;
  /** False when this checkout already has a card payment open. */
  add(a: Attempt): Promise<boolean>;
  /** Changes it with nothing in between. Returning null changes nothing. */
  change(id: string, fn: (a: Attempt) => Attempt | null): Promise<Attempt | null>;
  get(id: string): Promise<Attempt | null>;
  /** The open one for a checkout, or the latest. */
  forSession(sessionId: string): Promise<Attempt | null>;
  due(now: Date, limit: number): Promise<Attempt[]>;
  openWith(merchantId: string, provider: string): Promise<number>;
  /** Paid since then, and how many of those were disputed. */
  tally(merchantId: string, since: Date): Promise<{ paid: number; disputed: number }>;
}

export class MemoryCardStore implements CardStore {
  private conns = new Map<string, string>();
  private rows = new Map<string, string>();
  private all = () => [...this.rows.values()].map((x) => decode<Attempt>(x));
  async connections(merchantId: string) {
    return [...this.conns.values()].map((x) => decode<Connection>(x)).filter((c) => c.merchantId === merchantId).sort((a, b) => a.addedAt.getTime() - b.addedAt.getTime());
  }
  async putConnection(c: Connection) {
    this.conns.set(`${c.merchantId}|${c.provider}`, encode(c));
  }
  async dropConnection(merchantId: string, provider: string) {
    this.conns.delete(`${merchantId}|${provider}`);
  }
  async add(a: Attempt) {
    if (this.all().some((x) => x.sessionId === a.sessionId && isOpen(x))) return false;
    this.rows.set(a.id, encode(a));
    return true;
  }
  async change(id: string, fn: (a: Attempt) => Attempt | null) {
    const now = await this.get(id);
    const next = now && fn(now);
    if (next) this.rows.set(id, encode(next));
    return next ?? now;
  }
  async get(id: string) {
    const t = this.rows.get(id);
    return t ? decode<Attempt>(t) : null;
  }
  async forSession(sessionId: string) {
    const mine = this.all().filter((a) => a.sessionId === sessionId);
    return mine.find(isOpen) ?? mine.at(-1) ?? null;
  }
  async due(now: Date, limit: number) {
    return this.all().filter((a) => a.state !== "dead" && a.nextLook <= now).slice(0, limit);
  }
  async openWith(merchantId: string, provider: string) {
    return this.all().filter((a) => a.merchantId === merchantId && a.provider === provider && isOpen(a)).length;
  }
  async tally(merchantId: string, since: Date) {
    const paid = this.all().filter((a) => a.merchantId === merchantId && a.paidAt && a.paidAt >= since);
    return { paid: paid.length, disputed: paid.filter((a) => a.disputed).length };
  }
}

export const CARD_SCHEMA = `
create table if not exists recievr_card_connections (
  merchant_id text not null,
  provider text not null,
  added_at timestamptz not null,
  data jsonb not null,
  primary key (merchant_id, provider)
);
create table if not exists recievr_card_attempts (
  id text primary key,
  session_id text not null,
  merchant_id text not null,
  provider text not null,
  open boolean not null,
  next_look timestamptz,
  paid_at timestamptz,
  disputed boolean not null default false,
  created_at timestamptz not null,
  data jsonb not null
);
create unique index if not exists recievr_card_one_open on recievr_card_attempts (session_id) where open;
create index if not exists recievr_card_by_session on recievr_card_attempts (session_id, created_at);
create index if not exists recievr_card_due on recievr_card_attempts (next_look) where next_look is not null;
create index if not exists recievr_card_paid on recievr_card_attempts (merchant_id, paid_at) where paid_at is not null`;

type Row = { id: string; data: string };
const ROW = "id, data::text as data";

export class SqlCardStore implements CardStore {
  constructor(
    private readonly db: SqlClient,
    private readonly sealer: Sealer = PLAIN,
  ) {}
  async migrate() {
    for (const s of CARD_SCHEMA.split(";").map((x) => x.trim()).filter(Boolean)) await this.db.query(s);
  }
  private a = (r: Row) => decode<Attempt>(this.sealer.open(r.data, `card:${r.id}`));
  private columns = (a: Attempt) => [a.id, isOpen(a), a.state === "dead" ? null : a.nextLook.toISOString(), a.paidAt?.toISOString() ?? null, a.disputed, this.sealer.seal(encode(a), `card:${a.id}`)];

  async connections(merchantId: string) {
    return (await this.db.query<{ provider: string; data: string }>(`select provider, data::text as data from recievr_card_connections where merchant_id = $1 order by added_at`, [merchantId])).rows.map((r) => decode<Connection>(this.sealer.open(r.data, `cardkey:${merchantId}:${r.provider}`)));
  }
  async putConnection(c: Connection) {
    await this.db.query(`insert into recievr_card_connections (merchant_id, provider, added_at, data) values ($1, $2, $3, $4::jsonb) on conflict (merchant_id, provider) do update set added_at = excluded.added_at, data = excluded.data`, [c.merchantId, c.provider, c.addedAt.toISOString(), this.sealer.seal(encode(c), `cardkey:${c.merchantId}:${c.provider}`)]);
  }
  async dropConnection(merchantId: string, provider: string) {
    await this.db.query(`delete from recievr_card_connections where merchant_id = $1 and provider = $2`, [merchantId, provider]);
  }
  async add(a: Attempt) {
    const r = await this.db.query<{ id: string }>(`insert into recievr_card_attempts (id, open, next_look, paid_at, disputed, data, session_id, merchant_id, provider, created_at) values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10) on conflict do nothing returning id`, [...this.columns(a), a.sessionId, a.merchantId, a.provider, a.createdAt.toISOString()]);
    return r.rows.length === 1;
  }
  async change(id: string, fn: (a: Attempt) => Attempt | null) {
    return this.db.transaction(async (tx) => {
      const r = (await tx.query<Row>(`select ${ROW} from recievr_card_attempts where id = $1 for update`, [id])).rows[0];
      if (!r) return null;
      const now = this.a(r);
      const next = fn(now);
      if (!next) return now;
      await tx.query(`update recievr_card_attempts set open = $2, next_look = $3, paid_at = $4, disputed = $5, data = $6::jsonb where id = $1`, this.columns(next));
      return next;
    });
  }
  private async one(where: string, params: unknown[]) {
    const r = (await this.db.query<Row>(`select ${ROW} from recievr_card_attempts where ${where} limit 1`, params)).rows[0];
    return r ? this.a(r) : null;
  }
  get = (id: string) => this.one(`id = $1`, [id]);
  forSession = (sessionId: string) => this.one(`session_id = $1 order by open desc, created_at desc`, [sessionId]);
  async due(now: Date, limit: number) {
    return (await this.db.query<Row>(`select ${ROW} from recievr_card_attempts where next_look <= $1 order by next_look limit $2`, [now.toISOString(), limit])).rows.map(this.a);
  }
  async openWith(merchantId: string, provider: string) {
    return Number((await this.db.query<{ n: string }>(`select count(*) as n from recievr_card_attempts where merchant_id = $1 and provider = $2 and open`, [merchantId, provider])).rows[0]?.n ?? 0);
  }
  async tally(merchantId: string, since: Date) {
    const r = (await this.db.query<{ paid: string; disputed: string }>(`select count(*) as paid, count(*) filter (where disputed) as disputed from recievr_card_attempts where merchant_id = $1 and paid_at >= $2`, [merchantId, since.toISOString()])).rows[0];
    return { paid: Number(r?.paid ?? 0), disputed: Number(r?.disputed ?? 0) };
  }
}
