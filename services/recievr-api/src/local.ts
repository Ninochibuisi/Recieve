/**
 * Paying with local money, over HTTP: four routes for the customer's checkout and five for a partner's own app.
 *
 * Nothing in main.ts builds this yet, on purpose: it still needs an identity check, independent market rates, the
 * signer's calls and an audited contract. Without a LocalService the routes don't exist.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { RecievrEngine } from "@recievr/engine";
import { LocalError, type Country, type LocalDesk, type LocalOrder, type LocalPartners, type LocalStage, type LocalStore, type Partner } from "@recievr/local";

export type LocalDeps = {
  engine: Pick<RecievrEngine, "beginLocal" | "localSearched" | "localTerms" | "checkout">;
  desk: LocalDesk;
  store: LocalStore;
  /** Who is paying, as an identity check found them. Never a name typed at checkout. Null: not checked. */
  person(sessionId: string): Promise<{ id: string; name: string; wallets?: string[] } | null>;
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

  async price(token: string, country: string) {
    const { engine, desk } = this.deps;
    const t = await engine.localTerms(token);
    const q = await desk.quote(country, t.units, [t.merchant]);
    return { price: q ? { currency: q.currency, amount: q.localAmount.toString(), seconds: q.seconds } : null };
  }

  async start(token: string, country: string, agreed: bigint) {
    const { engine, desk } = this.deps;
    const who = await this.deps.person((await engine.checkout(token)).id);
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
    await this.deps.store.dropAsks(new Date(this.deps.now().getTime() - DAY));
    return this.deps.desk.tick();
  }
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

  /* the customer */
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
    return wire({ name: p.name, country: p.country, currency, wallet: p.wallet, accounts: p.accounts, status: p.status, rate: p.rate, done: p.done, market, decimals: local.deps.decimals, funds: f });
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
      const result = await desk.arrived(p.id, { id: b.id, amount: BigInt(b.amount), currency: b.currency, sender: b.sender, text: b.text, at, source: "partner" });
      return { result: { paid: "matched", "send back": "send_back", person: "being_checked", unknown: "no_match", used: "already_used" }[result] };
    },
  );
};

const wire = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x))) as Record<string, unknown>;
