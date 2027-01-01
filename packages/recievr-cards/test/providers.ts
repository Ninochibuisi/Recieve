/** Two card providers in memory, speaking Stripe's and Mollie's own shapes, and able to misbehave. */
import type { Fetch } from "../src/index.js";

export const SK = `rk_test_${"a".repeat(30)}`;
export const MK = `test_${"b".repeat(30)}`;

type Page = { id: string; ours: string; cents: number; currency: string; status: "open" | "paid" | "dead"; live: boolean; refunded: number; disputed: boolean; method: string; label: string; back: string };
export type Trouble = "silent" | "refuse" | "badkey" | "busy" | "garbage" | "silent-after" | "cant-close" | undefined;

export class Providers {
  pages = new Map<string, Page>();
  calls: { method: string; url: string; auth: string; body: string }[] = [];
  trouble: { stripe?: Trouble; mollie?: Trouble } = {};
  private idem = new Map<string, string>();
  private n = 0;

  pay(ref: string, change: Partial<Page> = {}) {
    Object.assign(this.pages.get(ref) as Page, { status: "paid" }, change);
  }
  only = () => [...this.pages.values()].at(-1) as Page;
  open = () => [...this.pages.values()].filter((p) => p.status === "open");

  fetch: Fetch = async (url, init) => {
    const u = new URL(url);
    this.calls.push({ method: init.method, url, auth: init.headers.authorization ?? "", body: init.body ?? "" });
    if (init.redirect !== "error") throw new Error("redirects must be refused");
    const who = u.hostname === "api.stripe.com" ? "stripe" : u.hostname === "api.mollie.com" ? "mollie" : null;
    if (!who) throw new Error(`unexpected host ${u.hostname}`);
    const t = this.trouble[who];
    const say = (status: number, body: unknown) => ({ status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });
    if (t === "silent") throw new Error("timed out");
    if (t === "refuse") return say(400, { error: "no" });
    if (t === "badkey") return say(401, { error: "no" });
    if (t === "busy") return say(429, { error: "slow down" });
    if (t === "garbage") return say(200, "<html>");
    const a = who === "stripe" ? this.stripe(u, init) : this.mollie(u, init);
    if (t === "silent-after") throw new Error("timed out after doing it");
    return say(a.status, a.body);
  };

  private make(prefix: string, idem: string | undefined, p: Omit<Page, "id" | "status" | "live" | "refunded" | "disputed">): Page {
    const was = idem && this.idem.get(idem);
    if (was) return this.pages.get(was) as Page;
    const id = `${prefix}${String(++this.n).padStart(12, "0")}`;
    const page: Page = { ...p, id, status: "open", live: false, refunded: 0, disputed: false };
    this.pages.set(id, page);
    if (idem) this.idem.set(idem, id);
    return page;
  }

  private stripe(u: URL, init: Parameters<Fetch>[1]): { status: number; body: unknown } {
    const view = (p: Page) => ({
      id: p.id, object: "checkout.session", url: p.status === "open" ? `https://checkout.stripe.com/c/pay/${p.id}` : null, client_reference_id: p.ours, amount_total: p.cents, currency: p.currency.toLowerCase(), livemode: p.live,
      status: p.status === "paid" ? "complete" : p.status === "dead" ? "expired" : "open", payment_status: p.status === "paid" ? "paid" : "unpaid",
      payment_intent: p.status === "paid" ? { id: "pi_1", latest_charge: { id: "ch_1", amount_refunded: p.refunded, disputed: p.disputed } } : null,
    });
    const m = /^\/v1\/checkout\/sessions(?:\/(cs_[A-Za-z0-9_]+)(\/expire)?)?$/.exec(u.pathname);
    if (!m) return { status: 404, body: {} };
    if (!m[1]) {
      const b = new URLSearchParams(init.body);
      const life = Number(b.get("expires_at")) * 1000 - Date.now();
      if (b.get("mode") !== "payment" || !b.get("success_url") || life < 30 * 60_000) return { status: 400, body: {} };
      return { status: 200, body: view(this.make("cs_test_", init.headers["idempotency-key"], { ours: b.get("client_reference_id") ?? "", cents: Number(b.get("line_items[0][price_data][unit_amount]")), currency: "USD", method: b.get("payment_method_types[0]") ?? "", label: b.get("line_items[0][price_data][product_data][name]") ?? "", back: b.get("success_url") ?? "" })) };
    }
    const p = this.pages.get(m[1]);
    if (!p) return { status: 404, body: {} };
    if (m[2]) {
      if (p.status !== "open" || this.trouble.stripe === "cant-close") return { status: 400, body: {} };
      p.status = "dead";
    }
    return { status: 200, body: view(p) };
  }

  private mollie(u: URL, init: Parameters<Fetch>[1]): { status: number; body: unknown } {
    const money = (c: number, currency: string) => ({ value: (c / 100).toFixed(2), currency });
    const view = (p: Page) => ({
      resource: "payment", id: p.id, mode: p.live ? "live" : "test", status: p.status === "dead" ? "expired" : p.status, amount: money(p.cents, p.currency), metadata: { recievr: p.ours },
      ...(p.refunded ? { amountRefunded: money(p.refunded, p.currency) } : {}), ...(p.disputed ? { amountChargedBack: money(p.cents, p.currency) } : {}), _links: { checkout: { href: `https://www.mollie.com/checkout/select-method/${p.id.slice(3)}` } },
    });
    if (u.pathname === "/v2/methods/creditcard") return { status: 200, body: { id: "creditcard", status: "activated" } };
    if (u.pathname === "/v2/payments") {
      const b = JSON.parse(init.body ?? "{}") as { amount: { value: string; currency: string }; metadata: { recievr: string }; method: string[]; description: string; redirectUrl: string };
      return { status: 201, body: view(this.make("tr_", init.headers["idempotency-key"], { ours: b.metadata.recievr, cents: Math.round(Number(b.amount.value) * 100), currency: b.amount.currency, method: b.method.join(), label: b.description, back: b.redirectUrl })) };
    }
    const p = this.pages.get(u.pathname.split("/").at(-1) ?? "");
    if (!p) return { status: 404, body: {} };
    // An opened card page can't be cancelled from outside.
    if (init.method === "DELETE") return { status: 422, body: {} };
    return { status: 200, body: view(p) };
  }
}
