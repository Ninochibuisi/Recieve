/**
 * Protected payments, over HTTP. Nothing in main.ts builds this yet, on purpose: the contract isn't audited or deployed
 * and the signer's calls aren't live. Without a HoldService the routes don't exist and nothing offers it.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { EngineError, type RecievrEngine } from "@recievr/engine";
import { toChecksumAddress } from "@recievr/core";
import { HoldError, type HoldDesk } from "@recievr/hold";

const HTTP: Record<HoldError["code"], number> = { INVALID: 400, NOT_FOUND: 404, LIMIT: 422, TOO_LATE: 409, WAIT: 409, FORBIDDEN: 403 };

export class HoldService {
  constructor(
    private readonly engine: Pick<RecievrEngine, "holdOffer" | "beginHold" | "checkout">,
    readonly desk: HoldDesk,
    private readonly checkoutOrigin: string,
  ) {}

  /** What the checkout needs: the offer, or where a payment already made stands. */
  async offered(token: string) {
    const v = await this.engine.checkout(token);
    const view = await this.desk.view(v.id);
    if (view && view.stage !== "waiting") return { view };
    const o = await this.engine.holdOffer(token);
    return o ? { offer: { option: `${o.chain}:${o.token}`, sendDays: o.sendDays, checkDays: o.checkDays } } : null;
  }
  async start(token: string, account: string, email: string) {
    const sale = await this.engine.beginHold(token);
    return this.desk.start(sale, toChecksumAddress(account), email, `${this.checkoutOrigin}/?session=${sale.sessionId}#${token}`);
  }
  private id = async (token: string) => (await this.engine.checkout(token)).id;
  async status(token: string) {
    return { view: await this.desk.view(await this.id(token), true) };
  }
  async call(token: string, what: "accept" | "dispute") {
    return this.desk.call(await this.id(token), what);
  }
  async say(token: string, text: string) {
    const id = await this.id(token);
    await this.desk.say(id, "buyer", text);
    return { view: await this.desk.view(id) };
  }
}

export const holdProblem = (err: unknown) => (err instanceof HoldError ? { status: HTTP[err.code], body: { error: { code: err.code, message: err.message } } } : null);

const EMAIL = /^[^\s@<>()[\],;:"]{1,64}@[^\s@<>()[\],;:"]{1,190}\.[A-Za-z]{2,24}$/;
export const holdRoutes = (hold: HoldService, token: (req: FastifyRequest) => string) => async (r: FastifyInstance) => {
  const obj = (properties: Record<string, unknown>) => ({ type: "object", additionalProperties: false, properties, required: Object.keys(properties) });
  r.setErrorHandler((err, _req, reply) => {
    const p = holdProblem(err);
    if (!p) throw err;
    return reply.code(p.status).send(p.body);
  });
  r.post("/v1/checkout/protect", { schema: { body: obj({ account: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" }, email: { type: "string", maxLength: 254 } }) } }, async (req, reply) => {
    const b = req.body as { account: string; email: string };
    if (!EMAIL.test(b.email)) throw new EngineError("INVALID_REQUEST", "Check the email address.");
    return reply.code(201).send(await hold.start(token(req), b.account, b.email));
  });
  r.get("/v1/checkout/protect", async (req) => hold.status(token(req)));
  r.post("/v1/checkout/protect/call", { schema: { body: obj({ what: { type: "string", enum: ["accept", "dispute"] } }) } }, async (req) => hold.call(token(req), (req.body as { what: "accept" | "dispute" }).what));
  r.post("/v1/checkout/protect/say", { schema: { body: obj({ text: { type: "string", minLength: 1, maxLength: 1_000 } }) } }, async (req) => hold.say(token(req), (req.body as { text: string }).text));
};
