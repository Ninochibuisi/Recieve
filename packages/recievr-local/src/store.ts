/** Local orders and partners, sealed at rest. Every change to an order is made against the version that was read. */
import { decode, encode, PLAIN, type Sealer, type SqlClient } from "@recievr/engine";
import type { Ask } from "./ask.js";
import type { Account, Partner } from "./match.js";
import type { IdCheck } from "./people.js";

/** reserving: waiting to see the dollars locked. waiting: the customer can pay. checking:
 * they say they have. sendback: paid from someone else's account. dispute: a person decides. letgo: the dollars weren't
 * locked in time, so the customer has moved on; we still make sure a late lock is undone. */
export type LocalStage = "reserving" | "waiting" | "checking" | "sendback" | "dispute" | "letgo" | "paid" | "closed";
const ENDED: LocalStage[] = ["paid", "closed"];

export type BankNotice = { id: string; amount: bigint; currency: string; sender: string; text: string; at: Date; source: "bank" | "partner" };
export type LocalOrder = {
  id: string;
  checkoutId: string;
  buyer: { id: string; name: string };
  country: string;
  currency: string;
  /** What to send, in the currency's smallest unit. */
  localAmount: bigint;
  code: string;
  partnerId: string;
  account: Account;
  key: string;
  terms: { ref: string; partner: string; merchant: string; amount: bigint; payBy: number; terms: string };
  reserveSig: string;
  stage: LocalStage;
  createdAt: Date;
  payBy: Date;
  /** When the customer was first shown where to pay. */
  shownAt?: Date;
  claimedAt?: Date;
  markedAt?: Date;
  notice?: BankNotice;
  /** Why a person is needed, in our words. */
  why?: string;
  confirmSig?: string;
  /** What our team chose, and why. It moves nothing: the resolver's own group approval does. */
  decision?: { at: Date; by: string; to: "shop" | "partner"; why: string };
  /** A person checked the money that arrived and asked the partner to confirm: they get the full time again. */
  clearedAt?: Date;
  endedAt?: Date;
  history: { at: Date; what: string }[];
};

/** A question waiting for a partner's app. An empty answer is a no. */
export type AskRow = { id: string; partnerId: string; ask: Ask; until: Date; answer?: string };

export interface LocalStore {
  /** Asks, or asks again. An answer already given is kept. */
  putAsk(a: AskRow): Promise<AskRow>;
  ask(id: string): Promise<AskRow | null>;
  openAsks(partnerId: string, now: Date): Promise<AskRow[]>;
  /** The first answer stands. False when it was answered before, has run out or isn't theirs. */
  answerAsk(partnerId: string, id: string, answer: string, now: Date): Promise<boolean>;
  dropAsks(before: Date): Promise<void>;
  /** A checkout's latest order. */
  forCheckout(checkoutId: string): Promise<LocalOrder | null>;
  putPartner(p: Partner): Promise<void>;
  changePartner(id: string, change: (p: Partner) => Partner): Promise<Partner | null>;
  partner(id: string): Promise<Partner | null>;
  partnersIn(country: string): Promise<Partner[]>;
  allPartners(): Promise<Partner[]>;
  /** Refused (false) when this checkout or this customer already has an open order. */
  addOrder(o: LocalOrder): Promise<boolean>;
  /** Changes an order as it stands, with nothing in between. Return null to leave it alone. */
  changeOrder(id: string, change: (o: LocalOrder) => LocalOrder | null): Promise<LocalOrder | null>;
  order(id: string): Promise<LocalOrder | null>;
  openOrders(limit: number): Promise<LocalOrder[]>;
  openForPartner(partnerId: string): Promise<LocalOrder[]>;
  /** Orders waiting for a person, oldest first. */
  forPerson(): Promise<LocalOrder[]>;
  /** A customer's orders since then, newest first. */
  buyerSince(buyerId: string, since: Date): Promise<LocalOrder[]>;
  /** Gives a bank notice to one order, for good. True for that order, however often it asks; false for any other. */
  useNotice(partnerId: string, noticeId: string, orderId: string): Promise<boolean>;
  putIdCheck(c: IdCheck): Promise<void>;
  idCheck(checkoutId: string): Promise<IdCheck | null>;
  /** Takes the names out of payments that ended before then, and drops old identity checks. */
  forget(before: Date): Promise<void>;
}

/** What stays once the names are gone: enough to add up money and a partner's record. */
const nameless = ({ notice: _n, ...o }: LocalOrder): LocalOrder => ({ ...o, buyer: { id: "", name: "" } });
const canForget = (o: LocalOrder, before: Date) => !!o.endedAt && o.endedAt < before && o.buyer.name !== "";

/** Still needs following. */
const isOpen = (o: LocalOrder) => !ENDED.includes(o.stage);
/** Still the customer's one open payment. */
const isTheirs = (o: LocalOrder) => isOpen(o) && o.stage !== "letgo";

const needsPerson = (o: LocalOrder) => o.stage === "dispute" || o.stage === "sendback";

export class MemoryLocalStore implements LocalStore {
  private readonly partners = new Map<string, string>();
  private readonly notices = new Map<string, string>();
  private readonly orders = new Map<string, string>();
  private readonly asks = new Map<string, AskRow>();
  private readonly checks = new Map<string, string>();
  async putIdCheck(c: IdCheck) {
    this.checks.set(c.checkoutId, encode(c));
  }
  async idCheck(checkoutId: string) {
    const t = this.checks.get(checkoutId);
    return t ? decode<IdCheck>(t) : null;
  }
  async forget(before: Date) {
    for (const o of this.all()) if (canForget(o, before)) this.orders.set(o.id, encode(nameless(o)));
    for (const [k, t] of this.checks) if (decode<IdCheck>(t).startedAt < before) this.checks.delete(k);
  }
  async putAsk(a: AskRow) {
    const was = this.asks.get(a.id);
    const next = { ...a, ...(was?.answer !== undefined ? { answer: was.answer } : {}) };
    this.asks.set(a.id, next);
    return next;
  }
  async ask(id: string) {
    return this.asks.get(id) ?? null;
  }
  async openAsks(partnerId: string, now: Date) {
    return [...this.asks.values()].filter((a) => a.partnerId === partnerId && a.answer === undefined && a.until > now);
  }
  async answerAsk(partnerId: string, id: string, answer: string, now: Date) {
    const a = this.asks.get(id);
    if (!a || a.partnerId !== partnerId || a.answer !== undefined || a.until <= now) return false;
    this.asks.set(id, { ...a, answer });
    return true;
  }
  async dropAsks(before: Date) {
    for (const a of this.asks.values()) if (a.until < before) this.asks.delete(a.id);
  }
  async forCheckout(checkoutId: string) {
    return this.all().filter((o) => o.checkoutId === checkoutId).at(-1) ?? null;
  }
  private all = () => [...this.orders.values()].map((x) => decode<LocalOrder>(x));
  async putPartner(p: Partner) {
    this.partners.set(p.id, encode(p));
  }
  async changePartner(id: string, change: (p: Partner) => Partner) {
    const p = await this.partner(id);
    if (p) await this.putPartner(change(p));
    return this.partner(id);
  }
  async partner(id: string) {
    const t = this.partners.get(id);
    return t ? decode<Partner>(t) : null;
  }
  async allPartners() {
    return [...this.partners.values()].map((x) => decode<Partner>(x));
  }
  async partnersIn(country: string) {
    return [...this.partners.values()].map((x) => decode<Partner>(x)).filter((p) => p.country === country);
  }
  async addOrder(o: LocalOrder) {
    if (this.all().some((x) => isTheirs(x) && (x.checkoutId === o.checkoutId || x.buyer.id === o.buyer.id))) return false;
    this.orders.set(o.id, encode(o));
    return true;
  }
  async changeOrder(id: string, change: (o: LocalOrder) => LocalOrder | null) {
    const t = this.orders.get(id);
    if (!t) return null;
    const next = change(decode<LocalOrder>(t));
    if (next) this.orders.set(id, encode(next));
    return next ?? decode<LocalOrder>(t);
  }
  async order(id: string) {
    const t = this.orders.get(id);
    return t ? decode<LocalOrder>(t) : null;
  }
  async openOrders(limit: number) {
    return this.all().filter(isOpen).slice(0, limit);
  }
  async openForPartner(partnerId: string) {
    return this.all().filter((o) => isOpen(o) && o.partnerId === partnerId);
  }
  async forPerson() {
    return this.all().filter(needsPerson);
  }
  async buyerSince(buyerId: string, since: Date) {
    return this.all().filter((o) => o.buyer.id === buyerId && o.createdAt >= since).reverse();
  }
  async useNotice(partnerId: string, noticeId: string, orderId: string) {
    const k = JSON.stringify([partnerId, noticeId]);
    if (!this.notices.has(k)) this.notices.set(k, orderId);
    return this.notices.get(k) === orderId;
  }
}

export const LOCAL_SCHEMA = `
create table if not exists recievr_local_partners (
  id text primary key,
  country text not null,
  data jsonb not null
);
create index if not exists recievr_local_partners_country on recievr_local_partners (country);
create table if not exists recievr_local_orders (
  id text primary key,
  partner_id text not null references recievr_local_partners(id),
  checkout text not null,
  buyer text not null,
  open boolean not null,
  theirs boolean not null,
  created_at timestamptz not null,
  data jsonb not null
);
create unique index if not exists recievr_local_one_per_checkout on recievr_local_orders (checkout) where theirs;
create unique index if not exists recievr_local_one_per_buyer on recievr_local_orders (buyer) where theirs;
create index if not exists recievr_local_open on recievr_local_orders (created_at) where open;
create index if not exists recievr_local_by_partner on recievr_local_orders (partner_id) where open;
create index if not exists recievr_local_by_buyer on recievr_local_orders (buyer, created_at);
create table if not exists recievr_local_notices (
  partner_id text not null,
  notice text not null,
  order_id text not null,
  primary key (partner_id, notice)
);
create index if not exists recievr_local_by_checkout on recievr_local_orders (checkout, created_at);
create table if not exists recievr_local_asks (
  id text primary key,
  partner_id text not null,
  until timestamptz not null,
  answer text,
  data jsonb not null
);
create index if not exists recievr_local_asks_open on recievr_local_asks (partner_id) where answer is null;
create table if not exists recievr_local_id_checks (
  checkout text primary key,
  started_at timestamptz not null,
  data jsonb not null
)`;

type Row = { id: string; data: string };
type AskSql = Row & { partner_id: string; until: string | Date; answer: string | null };
const ASK = "id, partner_id, until, answer, data::text as data";
export class SqlLocalStore implements LocalStore {
  constructor(
    private readonly db: SqlClient,
    private readonly sealer: Sealer = PLAIN,
  ) {}
  async migrate() {
    for (const s of LOCAL_SCHEMA.split(";").map((x) => x.trim()).filter(Boolean)) await this.db.query(s);
  }
  async putIdCheck(c: IdCheck) {
    await this.db.query(`insert into recievr_local_id_checks (checkout, started_at, data) values ($1, $2, $3::jsonb) on conflict (checkout) do update set started_at = excluded.started_at, data = excluded.data`, [c.checkoutId, c.startedAt.toISOString(), this.seal(c, `localid:${c.checkoutId}`)]);
  }
  async idCheck(checkoutId: string) {
    const r = (await this.db.query<Row>(`select checkout as id, data::text as data from recievr_local_id_checks where checkout = $1`, [checkoutId])).rows[0];
    return r ? decode<IdCheck>(this.sealer.open(r.data, `localid:${r.id}`)) : null;
  }
  async forget(before: Date) {
    await this.db.query(`delete from recievr_local_id_checks where started_at < $1`, [before.toISOString()]);
    const old = (await this.db.query<Row>(`select id, data::text as data from recievr_local_orders where not open and buyer <> '' and created_at < $1 order by created_at limit 500`, [before.toISOString()])).rows.map(this.o);
    for (const o of old) if (canForget(o, before)) await this.db.query(`update recievr_local_orders set buyer = '', data = $2::jsonb where id = $1`, [o.id, this.seal(nameless(o), `localorder:${o.id}`)]);
  }
  private a = (r: AskSql): AskRow => ({ id: r.id, partnerId: r.partner_id, until: new Date(r.until), ask: decode<Ask>(this.sealer.open(r.data, `localask:${r.id}`)), ...(r.answer === null ? {} : { answer: r.answer }) });
  async putAsk(a: AskRow) {
    const r = await this.db.query<AskSql>(`insert into recievr_local_asks (id, partner_id, until, data) values ($1, $2, $3, $4::jsonb) on conflict (id) do update set until = excluded.until returning ${ASK}`, [a.id, a.partnerId, a.until.toISOString(), this.seal(a.ask, `localask:${a.id}`)]);
    return this.a(r.rows[0] as AskSql);
  }
  async ask(id: string) {
    const r = (await this.db.query<AskSql>(`select ${ASK} from recievr_local_asks where id = $1`, [id])).rows[0];
    return r ? this.a(r) : null;
  }
  async openAsks(partnerId: string, now: Date) {
    return (await this.db.query<AskSql>(`select ${ASK} from recievr_local_asks where partner_id = $1 and answer is null and until > $2 order by until limit 50`, [partnerId, now.toISOString()])).rows.map(this.a);
  }
  async answerAsk(partnerId: string, id: string, answer: string, now: Date) {
    return (await this.db.query(`update recievr_local_asks set answer = $3 where id = $1 and partner_id = $2 and answer is null and until > $4 returning id`, [id, partnerId, answer, now.toISOString()])).rows.length === 1;
  }
  async dropAsks(before: Date) {
    await this.db.query(`delete from recievr_local_asks where until < $1`, [before.toISOString()]);
  }
  async forCheckout(checkoutId: string) {
    const r = (await this.db.query<Row>(`select id, data::text as data from recievr_local_orders where checkout = $1 order by created_at desc limit 1`, [checkoutId])).rows[0];
    return r ? this.o(r) : null;
  }
  private seal = (v: unknown, bind: string) => this.sealer.seal(encode(v), bind);
  private p = (r: Row) => decode<Partner>(this.sealer.open(r.data, `localpartner:${r.id}`));
  private o = (r: Row) => decode<LocalOrder>(this.sealer.open(r.data, `localorder:${r.id}`));
  async putPartner(p: Partner) {
    await this.db.query(`insert into recievr_local_partners (id, country, data) values ($1, $2, $3::jsonb) on conflict (id) do update set country = excluded.country, data = excluded.data`, [p.id, p.country, this.seal(p, `localpartner:${p.id}`)]);
  }
  async changePartner(id: string, change: (p: Partner) => Partner) {
    return this.db.transaction(async (tx) => {
      const r = (await tx.query<Row>(`select id, data::text as data from recievr_local_partners where id = $1 for update`, [id])).rows[0];
      if (!r) return null;
      const next = change(this.p(r));
      await tx.query(`update recievr_local_partners set country = $2, data = $3::jsonb where id = $1`, [id, next.country, this.seal(next, `localpartner:${id}`)]);
      return next;
    });
  }
  async partner(id: string) {
    const r = (await this.db.query<Row>(`select id, data::text as data from recievr_local_partners where id = $1`, [id])).rows[0];
    return r ? this.p(r) : null;
  }
  async allPartners() {
    return (await this.db.query<Row>(`select id, data::text as data from recievr_local_partners order by id`)).rows.map(this.p);
  }
  async partnersIn(country: string) {
    return (await this.db.query<Row>(`select id, data::text as data from recievr_local_partners where country = $1`, [country])).rows.map(this.p);
  }
  async addOrder(o: LocalOrder) {
    try {
      await this.db.query(`insert into recievr_local_orders (id, partner_id, checkout, buyer, open, theirs, created_at, data) values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`, [o.id, o.partnerId, o.checkoutId, this.sealer.tag(o.buyer.id), isOpen(o), isTheirs(o), o.createdAt.toISOString(), this.seal(o, `localorder:${o.id}`)]);
      return true;
    } catch (e) {
      if (/recievr_local_one_per/.test(String(e))) return false;
      throw e;
    }
  }
  async changeOrder(id: string, change: (o: LocalOrder) => LocalOrder | null) {
    return this.db.transaction(async (tx) => {
      const r = (await tx.query<Row>(`select id, data::text as data from recievr_local_orders where id = $1 for update`, [id])).rows[0];
      if (!r) return null;
      const now = this.o(r);
      const next = change(now);
      if (!next) return now;
      await tx.query(`update recievr_local_orders set open = $2, theirs = $3, data = $4::jsonb where id = $1`, [id, isOpen(next), isTheirs(next), this.seal(next, `localorder:${id}`)]);
      return next;
    });
  }
  async order(id: string) {
    const r = (await this.db.query<Row>(`select id, data::text as data from recievr_local_orders where id = $1`, [id])).rows[0];
    return r ? this.o(r) : null;
  }
  async openOrders(limit: number) {
    return (await this.db.query<Row>(`select id, data::text as data from recievr_local_orders where open order by created_at limit $1`, [limit])).rows.map(this.o);
  }
  async openForPartner(partnerId: string) {
    return (await this.db.query<Row>(`select id, data::text as data from recievr_local_orders where open and partner_id = $1`, [partnerId])).rows.map(this.o);
  }
  async forPerson() {
    // The stage is sealed with the rest, so the open ones are read and looked at here.
    return (await this.db.query<Row>(`select id, data::text as data from recievr_local_orders where open order by created_at`)).rows.map(this.o).filter(needsPerson);
  }
  async buyerSince(buyerId: string, since: Date) {
    return (await this.db.query<Row>(`select id, data::text as data from recievr_local_orders where buyer = $1 and created_at >= $2 order by created_at desc`, [this.sealer.tag(buyerId), since.toISOString()])).rows.map(this.o);
  }
  async useNotice(partnerId: string, noticeId: string, orderId: string) {
    const k = [partnerId, this.sealer.tag(noticeId)];
    await this.db.query(`insert into recievr_local_notices (partner_id, notice, order_id) values ($1, $2, $3) on conflict do nothing`, [...k, orderId]);
    const r = await this.db.query<{ order_id: string }>(`select order_id from recievr_local_notices where partner_id = $1 and notice = $2`, k);
    return r.rows[0]?.order_id === orderId;
  }
}
