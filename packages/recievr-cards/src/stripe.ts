import { ask, cents, isRecord, pageUrl, record, CardRefused, CardUnsure, type CardAsk, type CardFacts, type CardProvider, type Fetch } from "./provider.js";

const API = "https://api.stripe.com/v1/checkout/sessions";
const VERSION = "2026-11-18.endive";

/**
 * Stripe's own checkout page. It can be closed from here, and once closed nobody can pay on it, so the buyer can always
 * change their mind. Only restricted keys are taken: a full key could empty the business's account if it leaked.
 */
export class Stripe implements CardProvider {
  readonly id = "stripe";
  readonly name = "Stripe";
  readonly wallets = ["Apple Pay", "Google Pay"];
  readonly keyHelp = "A restricted key, starting rk_, with write access to Checkout Sessions and read access to PaymentIntents and Charges. Nothing else.";
  constructor(private readonly fetch: Fetch) {}

  readKey(key: string) {
    const m = /^rk_(live|test)_[A-Za-z0-9]{20,200}$/.exec(key);
    return m ? { live: m[1] === "live" } : null;
  }

  async tryKey(key: string) {
    const id = `try_${Date.now().toString(36)}`;
    const made = await this.create(key, { id, amountCents: 100, label: "Connection test", until: new Date(Date.now() + 35 * 60_000), returnTo: "https://example.com/" });
    const f = await this.close(key, made.ref);
    if (f.state !== "dead" || f.id !== id) throw new CardRefused("Stripe made a test page but wouldn't close it");
  }

  async create(key: string, a: CardAsk) {
    const back = (how: string) => `${a.returnTo}${a.returnTo.includes("?") ? "&" : "?"}card=${how}`;
    const body = new URLSearchParams({
      mode: "payment",
      // Cards only, which brings Apple Pay and Google Pay. Every other method can settle days later.
      "payment_method_types[0]": "card",
      "line_items[0][quantity]": "1",
      "line_items[0][price_data][currency]": "usd",
      "line_items[0][price_data][unit_amount]": String(a.amountCents),
      "line_items[0][price_data][product_data][name]": a.label,
      client_reference_id: a.id,
      "payment_intent_data[metadata][recievr]": a.id,
      expires_at: String(Math.ceil(a.until.getTime() / 1000)),
      success_url: back("back"),
      cancel_url: back("left"),
    });
    const r = await ask(this.fetch, this.name, API, { method: "POST", headers: { ...this.headers(key), "idempotency-key": a.id, "content-type": "application/x-www-form-urlencoded" }, body: body.toString() });
    return { ref: this.ref(r.id), url: pageUrl(r.url, "stripe.com", this.name) };
  }

  async look(key: string, ref: string) {
    return this.facts(await ask(this.fetch, this.name, `${API}/${this.ref(ref)}?expand[]=payment_intent.latest_charge`, { method: "GET", headers: this.headers(key) }));
  }

  async close(key: string, ref: string) {
    // It refuses when the page is already paid or closed. Either way the answer is in the look that follows.
    await ask(this.fetch, this.name, `${API}/${this.ref(ref)}/expire`, { method: "POST", headers: this.headers(key) }).catch((e: unknown) => {
      if (!(e instanceof CardRefused)) throw e;
    });
    return this.look(key, ref);
  }

  private headers(key: string): Record<string, string> {
    return { authorization: `Bearer ${key}`, "stripe-version": VERSION };
  }
  private ref(v: unknown): string {
    if (typeof v !== "string" || !/^cs_[A-Za-z0-9_]{10,200}$/.test(v)) throw new CardUnsure("Stripe gave a payment id we can't read");
    return v;
  }
  private facts(r: Record<string, unknown>): CardFacts {
    const charge = record(record(r.payment_intent).latest_charge);
    const state = r.payment_status === "paid" ? "paid" : r.status === "expired" ? "dead" : "open";
    if (state === "paid" && !isRecord(record(r.payment_intent).latest_charge)) throw new CardUnsure("Stripe left out the charge");
    if (typeof r.livemode !== "boolean") throw new CardUnsure("Stripe didn't say whether it was real money");
    return {
      state,
      id: String(r.client_reference_id ?? ""),
      amountCents: cents(r.amount_total, this.name),
      currency: String(r.currency ?? "").toUpperCase(),
      live: r.livemode,
      refundedCents: state === "paid" ? cents(charge.amount_refunded, this.name) : 0,
      disputed: charge.disputed === true,
    };
  }
}
