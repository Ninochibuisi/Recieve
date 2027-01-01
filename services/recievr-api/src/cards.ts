/** Paying by card, over HTTP: the customer's checkout, and a provider saying something changed. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { CardError, type CardDesk } from "@recievr/cards";
import type { RecievrEngine } from "@recievr/engine";

const HTTP: Record<CardError["code"], number> = { NOT_OFFERED: 422, STILL_OPEN: 409, INVALID: 400, NOT_FOUND: 404, TRY_AGAIN: 503 };

export class CardService {
  constructor(
    private readonly engine: Pick<RecievrEngine, "beginCard" | "cardBegun" | "checkout" | "sessionForOwner">,
    readonly desk: CardDesk,
    /** Off: nothing new is offered or connected, and payments already made are still followed. */
    readonly on: boolean,
  ) {}

  /** What the checkout shows, or null. Asks the provider nothing. */
  async offered(token: string): Promise<{ wallets: readonly string[]; amountCents: number; state: "none" | "open" | "paid" } | null> {
    const v = await this.engine.checkout(token);
    const amountCents = v.card?.amountCents ?? v.amountCents - (v.feeCents ?? 0);
    if (v.card) return { wallets: [], amountCents, state: "paid" };
    if (await this.desk.held(v.id)) return { wallets: [], amountCents, state: "open" };
    const shop = this.on && (v.state === "open" || v.state === "awaiting_payment") ? await this.engine.sessionForOwner(v.id) : null;
    const o = shop && (await this.desk.offered(shop.merchantId, amountCents));
    return o ? { wallets: o.wallets, amountCents, state: "none" } : null;
  }

  async start(token: string): Promise<{ url: string }> {
    if (!this.on) throw new CardError("NOT_OFFERED", "This shop doesn't take cards here. Pay another way.");
    const sale = await this.engine.beginCard(token);
    try {
      return await this.desk.start(sale);
    } finally {
      // Started or not, from here the card payment itself says whether the checkout is taken.
      await this.engine.cardBegun(sale.sessionId);
    }
  }
  async status(token: string) {
    return { state: await this.desk.status((await this.engine.checkout(token)).id) };
  }
  async leave(token: string) {
    return { state: await this.desk.leave((await this.engine.checkout(token)).id) };
  }
}

export const cardRoutes = (cards: CardService, token: (req: FastifyRequest) => string) => async (r: FastifyInstance) => {
  r.setErrorHandler((err, _req, reply) => {
    if (!(err instanceof CardError)) throw err;
    return reply.code(HTTP[err.code]).send({ error: { code: err.code, message: err.message } });
  });
  r.post("/v1/checkout/card", async (req, reply) => reply.code(201).send(await cards.start(token(req))));
  r.get("/v1/checkout/card", async (req) => cards.status(token(req)));
  r.post("/v1/checkout/card/leave", async (req) => cards.leave(token(req)));

  // Anyone can send this, and it says nothing we believe: it only makes us ask the provider. The answer is always the same.
  r.register(async (p) => {
    p.removeAllContentTypeParsers();
    p.addContentTypeParser("*", { parseAs: "string", bodyLimit: 8_192 }, (_req, _body, done) => done(null, null));
    p.post("/v1/cards/ping/:id", { schema: { params: { type: "object", properties: { id: { type: "string", pattern: "^card_[A-Za-z0-9]{24}$" } }, required: ["id"] } } }, async (req) => {
      await cards.desk.ping((req.params as { id: string }).id).catch(() => undefined); // The next tick asks again.
      return { ok: true };
    });
  });
};
