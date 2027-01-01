import { PLAIN, decode, encode, type Sealer, type SqlClient } from "@recievr/engine";

/** What either side says while it's being settled. Words only: shown as text, never as a link or markup. */
export type Note = { from: "buyer" | "shop"; text: string; at: Date };
export type HoldStage = "waiting" | "held" | "sent" | "disputed" | "paid" | "returned" | "never";

/** One buyer's wallet paying for one checkout. Its name is the contract's own key for it. */
export type HoldRow = {
  id: string;
  sessionId: string;
  merchantId: string;
  shop: string;
  reference: string;
  payer: string;
  merchant: string;
  ref: string;
  units: bigint;
  amountCents: number;
  /** Unix seconds, as the contract has them. */
  sendBy: number;
  checkTime: number;
  objectBy?: number;
  disputedAt?: number;
  stage: HoldStage;
  /** Where the chain was the last time the money was still in the contract. */
  block: number;
  end?: { merchant: bigint; fee: bigint; returned: bigint; txHash: string };
  createdAt: Date;
  nextLook: Date;
  /** The sale knows this stage. */
  told?: HoldStage;
  /** So the buyer can come back to say it arrived, or that it didn't. Removed when it's over. */
  link?: string;
  email?: string;
  said: string[];
  notes: Note[];
  tracking?: string;
  decision?: { by: string; why: string; toShopBps: number; at: Date };
};

export const isOver = (h: HoldRow) => h.stage === "paid" || h.stage === "returned" || h.stage === "never";

export interface HoldStore {
  /** False when this wallet is already paying for this checkout. */
  add(h: HoldRow): Promise<boolean>;
  change(id: string, fn: (h: HoldRow) => HoldRow | null): Promise<HoldRow | null>;
  get(id: string): Promise<HoldRow | null>;
  /** The one with money in it, or the latest. */
  forSession(sessionId: string): Promise<HoldRow | null>;
  due(now: Date, limit: number): Promise<HoldRow[]>;
  disputed(): Promise<HoldRow[]>;
  /** What one wallet has open: payments and objections. */
  openFor(payer: string): Promise<{ cents: number; disputes: number }>;
}

const hasMoney = (h: HoldRow) => h.stage !== "waiting" && h.stage !== "never";

export class MemoryHoldStore implements HoldStore {
  private rows = new Map<string, string>();
  private all = () => [...this.rows.values()].map((x) => decode<HoldRow>(x));
  async add(h: HoldRow) {
    if (this.rows.has(h.id)) return false;
    this.rows.set(h.id, encode(h));
    return true;
  }
  async change(id: string, fn: (h: HoldRow) => HoldRow | null) {
    const now = await this.get(id);
    const next = now && fn(now);
    if (next) this.rows.set(id, encode(next));
    return next ?? now;
  }
  async get(id: string) {
    const t = this.rows.get(id);
    return t ? decode<HoldRow>(t) : null;
  }
  async forSession(sessionId: string) {
    const mine = this.all().filter((h) => h.sessionId === sessionId);
    return mine.find(hasMoney) ?? mine.at(-1) ?? null;
  }
  async due(now: Date, limit: number) {
    return this.all().filter((h) => (!isOver(h) || h.told !== h.stage) && h.nextLook <= now).slice(0, limit);
  }
  async disputed() {
    return this.all().filter((h) => h.stage === "disputed");
  }
  async openFor(payer: string) {
    const mine = this.all().filter((h) => h.payer === payer && hasMoney(h) && !isOver(h));
    return { cents: mine.reduce((a, h) => a + h.amountCents, 0), disputes: mine.filter((h) => h.stage === "disputed").length };
  }
}

export const HOLD_SCHEMA = `
create table if not exists recievr_holds (
  id text primary key,
  session_id text not null,
  payer text not null,
  money boolean not null,
  disputed boolean not null,
  next_look timestamptz,
  created_at timestamptz not null,
  data jsonb not null
);
create index if not exists recievr_holds_session on recievr_holds (session_id, created_at);
create index if not exists recievr_holds_due on recievr_holds (next_look) where next_look is not null;
create index if not exists recievr_holds_disputed on recievr_holds (created_at) where disputed;
create index if not exists recievr_holds_payer on recievr_holds (payer) where money and next_look is not null`;

type Row = { id: string; data: string };
const ROW = "select id, data::text as data from recievr_holds";

export class SqlHoldStore implements HoldStore {
  constructor(
    private readonly db: SqlClient,
    private readonly sealer: Sealer = PLAIN,
  ) {}
  async migrate() {
    for (const s of HOLD_SCHEMA.split(";").map((x) => x.trim()).filter(Boolean)) await this.db.query(s);
  }
  private h = (r: Row) => decode<HoldRow>(this.sealer.open(r.data, `hold:${r.id}`));
  private columns = (h: HoldRow) => [h.id, hasMoney(h), h.stage === "disputed", isOver(h) && h.told === h.stage ? null : h.nextLook.toISOString(), this.sealer.seal(encode(h), `hold:${h.id}`)];
  private many = async (where: string, params: unknown[]) => (await this.db.query<Row>(`${ROW} where ${where}`, params)).rows.map(this.h);

  async add(h: HoldRow) {
    const r = await this.db.query(`insert into recievr_holds (id, money, disputed, next_look, data, session_id, payer, created_at) values ($1, $2, $3, $4, $5::jsonb, $6, $7, $8) on conflict do nothing returning id`, [...this.columns(h), h.sessionId, this.sealer.tag(h.payer), h.createdAt.toISOString()]);
    return r.rows.length === 1;
  }
  async change(id: string, fn: (h: HoldRow) => HoldRow | null) {
    return this.db.transaction(async (tx) => {
      const r = (await tx.query<Row>(`${ROW} where id = $1 for update`, [id])).rows[0];
      if (!r) return null;
      const now = this.h(r);
      const next = fn(now);
      if (!next) return now;
      await tx.query(`update recievr_holds set money = $2, disputed = $3, next_look = $4, data = $5::jsonb where id = $1`, this.columns(next));
      return next;
    });
  }
  get = async (id: string) => (await this.many(`id = $1`, [id]))[0] ?? null;
  forSession = async (sessionId: string) => (await this.many(`session_id = $1 order by money desc, created_at desc limit 1`, [sessionId]))[0] ?? null;
  due = (now: Date, limit: number) => this.many(`next_look <= $1 order by next_look limit $2`, [now.toISOString(), limit]);
  disputed = () => this.many(`disputed order by created_at`, []);
  async openFor(payer: string) {
    const mine = (await this.many(`payer = $1 and money and next_look is not null`, [this.sealer.tag(payer)])).filter((h) => !isOver(h));
    return { cents: mine.reduce((a, h) => a + h.amountCents, 0), disputes: mine.filter((h) => h.stage === "disputed").length };
  }
}
