import { ask, pageUrl, record, CardRefused, CardUnsure, type CardAsk, type CardFacts, type CardProvider, type Fetch } from "./provider.js";

const API = "https://api.mollie.com/v2";
/** Its own words: these can never turn into a payment. */
const DEAD = new Set(["failed", "canceled", "expired"]);

/** Mollie's own checkout page. A page someone opened can't always be closed from here; then we wait for it to end. */
export class Mollie implements CardProvider {
  readonly id = "mollie";
  readonly name = "Mollie";
  readonly wallets = ["Apple Pay"];
  readonly keyHelp = "The live API key from your website profile, starting live_. Cards must be switched on for that profile.";
  constructor(private readonly fetch: Fetch) {}

  readKey(key: string) {
    const m = /^(live|test)_[A-Za-z0-9]{25,100}$/.exec(key);
    return m ? { live: m[1] === "live" } : null;
  }

  async tryKey(key: string) {
    const r = await this.call(key, "GET", "/methods/creditcard");
    if (r.status !== undefined && r.status !== null && r.status !== "activated") throw new CardRefused("Cards aren't switched on for this Mollie profile yet");
  }

  async create(key: string, a: CardAsk) {
    const back = `${a.returnTo}${a.returnTo.includes("?") ? "&" : "?"}card=`;
    const r = await this.call(key, "POST", "/payments", {
      amount: { currency: "USD", value: `${Math.floor(a.amountCents / 100)}.${String(a.amountCents % 100).padStart(2, "0")}` },
      description: a.label,
      method: ["creditcard", "applepay"],
      redirectUrl: `${back}back`,
      cancelUrl: `${back}left`,
      ...(a.pingUrl ? { webhookUrl: a.pingUrl } : {}),
      metadata: { recievr: a.id },
    }, a.id);
    return { ref: this.ref(r.id), url: pageUrl(record(record(r._links).checkout).href, "mollie.com", this.name) };
  }

  async look(key: string, ref: string) {
    return this.facts(await this.call(key, "GET", `/payments/${this.ref(ref)}`));
  }

  async close(key: string, ref: string) {
    // Only some payments can be cancelled, and only for a while. What counts is the look that follows.
    await this.call(key, "DELETE", `/payments/${this.ref(ref)}`).catch((e: unknown) => {
      if (!(e instanceof CardRefused)) throw e;
    });
    return this.look(key, ref);
  }

  private call(key: string, method: string, path: string, body?: unknown, idem?: string) {
    return ask(this.fetch, this.name, `${API}${path}`, { method, headers: { authorization: `Bearer ${key}`, ...(idem ? { "idempotency-key": idem } : {}), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  }
  private ref(v: unknown): string {
    if (typeof v !== "string" || !/^tr_[A-Za-z0-9]{6,60}$/.test(v)) throw new CardUnsure("Mollie gave a payment id we can't read");
    return v;
  }
  /** Dollars as Mollie writes them: "12.34". */
  private money(v: unknown): { cents: number; currency: string } {
    const m = record(v);
    const x = /^(\d{1,10})\.(\d{2})$/.exec(String(m.value ?? ""));
    if (!x) throw new CardUnsure("Mollie gave an amount we can't read");
    return { cents: Number(x[1]) * 100 + Number(x[2]), currency: String(m.currency ?? "") };
  }
  private facts(r: Record<string, unknown>): CardFacts {
    const total = this.money(r.amount);
    if (r.mode !== "live" && r.mode !== "test") throw new CardUnsure("Mollie didn't say whether it was real money");
    const status = String(r.status ?? "");
    return {
      state: status === "paid" ? "paid" : DEAD.has(status) ? "dead" : "open",
      id: String(record(r.metadata).recievr ?? ""),
      amountCents: total.cents,
      currency: total.currency,
      live: r.mode === "live",
      refundedCents: r.amountRefunded ? this.money(r.amountRefunded).cents : 0,
      disputed: !!r.amountChargedBack && this.money(r.amountChargedBack).cents > 0,
    };
  }
}
