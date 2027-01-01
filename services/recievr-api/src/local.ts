/**
 * Paying with local money, over HTTP: the customer's checkout, a partner's own app, and signed messages from banks.
 *
 * Nothing in main.ts builds this yet, on purpose: it still needs an identity service and rate sources we have accounts
 * with, the signer's calls and an audited contract. Without a LocalService the routes don't exist.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { verifyWebhook } from "@recievr/core";
import type { RecievrEngine } from "@recievr/engine";
import { LocalError, type BankNotice, type Country, type LocalDesk, type LocalOrder, type LocalPartners, type LocalStage, type LocalStore, type Partner, type People } from "@recievr/local";

export type LocalDeps = {
  engine: Pick<RecievrEngine, "beginLocal" | "localSearched" | "localTerms" | "checkout">;
  desk: LocalDesk;
  store: LocalStore;
  /** Who is paying, as an identity check found them. Never a name typed at checkout. */
  people: Pick<People, "start" | "state" | "find">;
  /** Where the customer comes back to after proving who they are. */
  checkoutUrl(sessionId: string): string;
  /** Services that read partners' accounts and tell us what arrived: name to signing secrets. */
  bankFeeds: Record<string, string[]>;
  partners: LocalPartners;
  /** Where the partner app is served. Only its pages may call the partner routes from a browser. */
  partnerOrigin?: string;
  /** The partner's dollars, and local money for a dollar, to show in their app. */
  funds(wallet: string): Promise<{ signer: string; free: bigint; held: bigint; maxOrder: bigint; maxDay: bigint }>;
  market(currency: string): Promise<number | null>;
  countries: Record<string, Country>;
  decimals: number;
  now(): Date;
};

const STEPS: Record<LocalStage, string> = { reserving: "finding", waiting: "pay", checking: "checking", sendback: "help", dispute: "help", letgo: "try_again", paid: "paid", closed: "ended" };
const DAY = 86_400_000;
/** Names and bank messages are kept this long after a payment ends, for disputes and refunds, then removed. */
const KEEP_NAMES = 180 * DAY;

export class LocalService {
  constructor(readonly deps: LocalDeps) {}

  async partner(req: FastifyRequest): Promise<Partner> {
    const p = await this.deps.partners.bySecret(/^Bearer (\S+)$/.exec(String(req.headers.authorization ?? ""))?.[1] ?? "");
    if (!p) throw new LocalError("NOT_FOUND", "sign in again");
    return p;
  }

  /** For the engine: an order that is open, or paid but not yet seen by the payment watcher, keeps its checkout. */
  static async held(store: LocalStore, sessionId: string): Promise<boolean> {
    const o = await store.forCheckout(sessionId);
    return !!o && o.stage !== "closed" && o.stage !== "letgo";
  }

  private async mine(token: string): Promise<LocalOrder> {
    const o = await this.deps.store.forCheckout((await this.deps.engine.checkout(token)).id);
    if (!o) throw new LocalError("NOT_FOUND", "payment not found");
    return o;
  }

  /** What the checkout needs to offer this, or null when it can't be offered here. */
  async offered(token: string): Promise<{ countries: { code: string; currency: string; methods: string[] }[]; open: boolean } | null> {
    const countries = Object.values(this.deps.countries).filter((c) => c.open).map(({ code, currency, methods }) => ({ code, currency, methods }));
    const open = await LocalService.held(this.deps.store, (await this.deps.engine.checkout(token)).id);
    if (!open && (!countries.length || !(await this.deps.engine.localTerms(token).catch(() => null)))) return null;
    return { countries, open };
  }

  async person(token: string) {
    return { person: await this.deps.people.state((await this.deps.engine.checkout(token)).id) };
  }
  async prove(token: string) {
    const { id } = await this.deps.engine.checkout(token);
    await this.deps.engine.localTerms(token); // Nobody is asked for their papers for a checkout that can't take this.
    return this.deps.people.start(id, this.deps.checkoutUrl(id));
  }

  /** Money a bank feed saw arrive. Signed over the exact bytes; an old or repeated message does nothing. */
  async bank(feed: string, header: string, raw: string): Promise<{ result: string }> {
    const secrets = Object.hasOwn(this.deps.bankFeeds, feed) ? (this.deps.bankFeeds[feed] as string[]) : [];
    if (!verifyWebhook(secrets, header, raw, Math.floor(this.deps.now().getTime() / 1000)).ok) throw new LocalError("NOT_FOUND", "not found");
    const n = readNotice(raw);
    const partner = (await this.deps.store.allPartners()).find((p) => p.status !== "removed" && p.accounts.some((a) => a.number === n.account));
    if (!partner) return { result: "no_match" };
    return { result: RESULTS[await this.deps.desk.arrived(partner.id, { id: `${feed}:${n.id}`, amount: n.amount, currency: n.currency, sender: n.sender, text: n.text, at: n.at, source: "bank" })] };
  }

  async price(token: string, country: string) {
    const { engine, desk } = this.deps;
    const t = await engine.localTerms(token);
    const q = await desk.quote(country, t.units, [t.merchant]);
    return { price: q ? { currency: q.currency, amount: q.localAmount.toString(), seconds: q.seconds } : null };
  }

  async start(token: string, country: string, agreed: bigint) {
    const { engine, desk } = this.deps;
    const who = await this.deps.people.find((await engine.checkout(token)).id);
    if (!who) throw new LocalError("ID_NEEDED", "Confirm who you are before paying this way.");
    const t = await engine.beginLocal(token);
    try {
      const v = await desk.start({ checkoutId: t.sessionId, ref: t.ref, merchant: t.merchant, units: t.units, agreed, country, buyer: { ...who, idChecked: true } });
      return this.show(v);
    } finally {
      // Found or not, from here the order itself says whether the checkout is taken.
      await engine.localSearched(t.sessionId);
    }
  }

  async status(token: string) {
    const o = await this.mine(token);
    return this.show(await this.deps.desk.status(o.id, o.buyer.id));
  }
  async iPaid(token: string) {
    const o = await this.mine(token);
    return this.show(await this.deps.desk.iPaid(o.id, o.buyer.id));
  }

  private show(v: Awaited<ReturnType<LocalDesk["status"]>>) {
    return { step: STEPS[v.stage], currency: v.currency, amount: v.localAmount.toString(), pay_by: v.payBy.toISOString(), ...(v.payTo ? { pay_to: v.payTo } : {}) };
  }

  /** Follows every open payment, and forgets old questions. */
  async tick(): Promise<{ failed: number }> {
    const now = this.deps.now().getTime();
    await this.deps.store.dropAsks(new Date(now - DAY));
    await this.deps.store.forget(new Date(now - KEEP_NAMES));
    return this.deps.desk.tick();
  }
}

const RESULTS = { paid: "matched", "send back": "send_back", person: "being_checked", unknown: "no_match", used: "already_used" } as const;

/** A bank feed's message, or an error if any part isn't what it must be. */
function readNotice(raw: string): Omit<BankNotice, "source"> & { account: string } {
  const b = JSON.parse(raw) as Record<string, unknown>;
  const text = (k: string, max: number, min = 1) => {
    const v = b[k];
    if (typeof v !== "string" || v.length < min || v.length > max) throw new LocalError("INVALID", `${k} isn't right`);
    return v;
  };
  const [amount, currency, at] = [text("amount", 18), text("currency", 3), new Date(text("at", 40))];
  if (!/^[1-9]\d*$/.test(amount) || !/^[A-Z]{3}$/.test(currency) || Number.isNaN(at.getTime())) throw new LocalError("INVALID", "the amount, currency or time isn't right");
  return { id: text("id", 200), account: text("account", 100), amount: BigInt(amount), currency, sender: text("sender", 200), text: text("text", 500, 0), at };
}

const HTTP: Record<LocalError["code"], number> = { CLOSED: 422, NOBODY: 503, ID_NEEDED: 403, BUSY: 409, WAIT: 429, INVALID: 400, NOT_FOUND: 404 };

export const localRoutes = (local: LocalService, token: (req: FastifyRequest) => string) => async (r: FastifyInstance) => {
  const { store, desk, now } = local.deps;
  const obj = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: "object", additionalProperties: false, properties, required });
  const whole = { type: "string", pattern: "^[1-9][0-9]{0,17}$" };
  const country = { type: "string", pattern: "^[A-Z]{2}$" };
  const text = (maxLength: number, minLength = 1) => ({ type: "string", minLength, maxLength });

  r.setErrorHandler((err, req, reply) => {
    if (!(err instanceof LocalError)) throw err;
    const signIn = err.code === "NOT_FOUND" && req.url.startsWith("/v1/partner") && err.message === "sign in again";
    return reply.code(signIn ? 401 : HTTP[err.code]).send({ error: { code: signIn ? "UNAUTHORIZED" : err.code, message: err.message } });
  });

  /* banks */
  r.register(async (b) => {
    b.removeAllContentTypeParsers();
    b.addContentTypeParser("*", { parseAs: "string", bodyLimit: 8_192 }, (_req, body, done) => done(null, body));
    b.post("/v1/local/bank/:feed", { schema: { params: obj({ feed: { type: "string", pattern: "^[a-z0-9-]{2,32}$" } }) } }, async (req) => local.bank((req.params as { feed: string }).feed, String(req.headers["recievr-signature"] ?? ""), String(req.body ?? "")));
  });

  /* the customer */
  r.get("/v1/checkout/local/person", async (req) => local.person(token(req)));
  r.post("/v1/checkout/local/person", async (req, reply) => reply.code(201).send(await local.prove(token(req))));
  r.get("/v1/checkout/local/price", { schema: { querystring: obj({ country }) } }, async (req) => local.price(token(req), (req.query as { country: string }).country));
  r.post("/v1/checkout/local", { schema: { body: obj({ country, agreed: whole }) } }, async (req, reply) => {
    const b = req.body as { country: string; agreed: string };
    return reply.code(201).send(await local.start(token(req), b.country, BigInt(b.agreed)));
  });
  r.get("/v1/checkout/local", async (req) => local.status(token(req)));
  r.post("/v1/checkout/local/sent", async (req) => local.iPaid(token(req)));

  /* a partner's app */
  r.get("/v1/partner/me", async (req) => {
    const p = await local.partner(req);
    const currency = local.deps.countries[p.country]?.currency ?? "";
    const [f, market] = await Promise.all([local.deps.funds(p.wallet).catch(() => null), local.deps.market(currency).catch(() => null)]);
    return wire({ name: p.name, country: p.country, currency, wallet: p.wallet, accounts: p.accounts, status: p.status, agreed: p.agreedAt !== undefined, rate: p.rate, done: p.done, market, decimals: local.deps.decimals, funds: f });
  });
  // Looking for questions is also how the app says it's there.
  r.get("/v1/partner/asks", async (req) => {
    const p = await local.partner(req);
    await store.changePartner(p.id, (x) => ({ ...x, seenAt: now() }));
    return { data: (await store.openAsks(p.id, now())).map((a) => ({ id: a.id, until: a.until, ...wire(a.ask) })) };
  });
  r.post("/v1/partner/asks/:id", { schema: { params: obj({ id: { type: "string", pattern: "^(reserve|received)_[A-Za-z0-9_-]{4,64}$" } }), body: obj({ signature: { type: "string", pattern: "^(0x[0-9a-fA-F]{130})?$" } }) } }, async (req) => {
    const p = await local.partner(req);
    const { id } = req.params as { id: string };
    const { signature } = req.body as { signature: string };
    const a = await store.ask(id);
    // "Not yet" about money isn't a no: it stays open, and the customer's dollars stay held.
    if (a?.partnerId === p.id && a.ask.kind === "received" && !signature) return { ok: true };
    if (!(await store.answerAsk(p.id, id, signature, now()))) throw new LocalError("NOT_FOUND", "that question has closed");
    if (a?.ask.kind === "received") await desk.step(a.ask.orderId).catch(() => undefined); // The next tick tries again.
    return { ok: true };
  });
  /** They've read that a bank can take a transfer back after a fraud report, and that the loss is theirs. */
  r.post("/v1/partner/agree", async (req) => {
    const p = await local.partner(req);
    await store.changePartner(p.id, (x) => ({ ...x, agreedAt: x.agreedAt ?? now() }));
    return { ok: true };
  });
  r.post("/v1/partner/rate", { schema: { body: obj({ rate: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } }) } }, async (req) => {
    const p = await local.partner(req);
    await store.changePartner(p.id, (x) => ({ ...x, rate: (req.body as { rate: number }).rate, rateAt: now(), seenAt: now() }));
    return { ok: true };
  });
  r.get("/v1/partner/orders", async (req) => {
    const p = await local.partner(req);
    // The buyer's name is shown because the partner must check whose account the money came from.
    return { data: (await store.openForPartner(p.id)).filter((o) => o.shownAt).map((o) => ({ id: o.id, step: STEPS[o.stage], from: o.buyer.name, currency: o.currency, amount: o.localAmount.toString(), code: o.code, pay_by: o.payBy })) };
  });
  r.post(
    "/v1/partner/arrivals",
    { schema: { body: obj({ id: text(100), amount: whole, currency: { type: "string", pattern: "^[A-Z]{3}$" }, sender: text(200), text: text(500, 0), at: text(40) }) } },
    async (req) => {
      const p = await local.partner(req);
      const b = req.body as { id: string; amount: string; currency: string; sender: string; text: string; at: string };
      const at = new Date(b.at);
      if (Number.isNaN(at.getTime()) || at.getTime() > now().getTime() + 60_000) throw new LocalError("INVALID", "Give the time the money arrived.");
      const result = await desk.arrived(p.id, { id: `typed:${b.id}`, amount: BigInt(b.amount), currency: b.currency, sender: b.sender, text: b.text, at, source: "partner" });
      return { result: RESULTS[result] };
    },
  );
};

const wire = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x))) as Record<string, unknown>;
