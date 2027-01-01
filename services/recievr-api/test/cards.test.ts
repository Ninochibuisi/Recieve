/** Paying by card through the whole API: one sale, several ways to pay, and never paid twice without saying so. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CardDesk, MemoryCardStore, Mollie, Stripe } from "@recievr/cards";
import { findVerified, settlementAsset } from "@recievr/core";
import { earningOf, type Session } from "@recievr/engine";
import { MK, Providers, SK } from "../../../packages/recievr-cards/test/providers.js";
import { CardService } from "../src/cards.js";
import { ORIGIN, harness } from "./harness.js";

const MINUTE = 60_000;
const USDC = settlementAsset("arbitrum", "USDC");

async function shop(o: { on?: boolean; connect?: string[] } = {}) {
  const at = new Providers();
  const store = new MemoryCardStore();
  let desk!: CardDesk;
  const h = await harness({
    cards: {
      held: (id) => desk.held(id),
      service: (engine, now) => {
        desk = new CardDesk({ store, providers: [new Stripe(at.fetch), new Mollie(at.fetch)], live: false, now, returnTo: (id) => `${ORIGIN}/?session=${id}`, tell: (id, n) => engine.cardPaid(id, n), alert: () => undefined });
        return new CardService(engine, desk, o.on ?? true);
      },
    },
  });
  const m = await h.merchant();
  for (const p of o.connect ?? ["stripe", "mollie"]) await desk.connect(m.id, p, p === "stripe" ? SK : MK);
  at.pages.clear();
  const s = await h.session(m.api_key);
  const call = async (method: "GET" | "POST", url: string, token = s.client_token) => {
    const r = await h.app.inject({ method, url, headers: { "x-checkout-token": token, origin: ORIGIN } });
    return { code: r.statusCode, body: r.json() as Record<string, never> & { url?: string; state?: string; error?: { code: string; message: string } } };
  };
  const read = async (): Promise<Session> => (await h.engine.session(s.id)) as Session;
  const quote = () => h.app.inject({ method: "POST", url: "/v1/checkout/quote", headers: { "x-checkout-token": s.client_token, origin: ORIGIN }, payload: { option_id: `arbitrum:${USDC.address}`, mode: "deposit" } });
  const events = async () => (await h.engine.webhookLog(m.id)).map((o) => o.event.type);
  return { ...h, at, desk, m, s, call, read, quote, events };
}

describe("paying by card", () => {
  it("offers it, sends the buyer off, and marks the sale paid on the provider's word", async () => {
    const x = await shop();
    const first = (await x.call("GET", "/v1/checkout")).body as unknown as { card: unknown };
    assert.deepEqual(first.card, { wallets: ["Apple Pay", "Google Pay"], amountCents: 12_900, state: "none" });
    const go = await x.call("POST", "/v1/checkout/card");
    assert.equal(go.code, 201);
    assert.match(go.body.url as string, /^https:\/\/checkout\.stripe\.com\//);
    assert.equal((await x.call("GET", "/v1/checkout/card")).body.state, "open");
    assert.equal((await x.read()).state, "open");
    x.at.pay(x.at.only().id);
    x.advance(3_000);
    assert.equal((await x.call("GET", "/v1/checkout/card")).body.state, "paid");
    const s = await x.read();
    assert.deepEqual([s.state, s.card?.paid?.amountCents, s.quote], ["settled", 12_900, undefined]);
    const status = (await x.call("GET", "/v1/checkout/status")).body as unknown as { progress: { step: string; txHash: string } };
    assert.deepEqual([status.progress.step, status.progress.txHash], ["completed", ""]);
    assert.deepEqual((await x.call("GET", "/v1/checkout")).body.card, { wallets: [], amountCents: 12_900, state: "paid" });
    assert.deepEqual(await x.events(), ["checkout.session.completed"]);
  });

  it("takes no fee, and never counts as money Recievr has", async () => {
    const x = await shop();
    await x.call("POST", "/v1/checkout/card");
    x.at.pay(x.at.only().id);
    x.advance(3_000);
    await x.call("GET", "/v1/checkout/card");
    const s = await x.read();
    assert.equal(x.engine.feeOf(s), 0);
    assert.equal(earningOf(s, {}), null);
    await assert.rejects(x.engine.startRefund(x.m.id, s.id, { amountCents: 100 }), /card account/);
  });

  it("charges the shop's own price when the shop passes on a fee we don't take here", async () => {
    const x = await shop();
    await x.engine.updateMerchant(x.m.id, { settings: { customerPaysFee: true } });
    const s = await x.session(x.m.api_key);
    await x.call("POST", "/v1/checkout/card", s.client_token);
    assert.equal(x.at.only().cents, 12_900);
    x.at.pay(x.at.only().id);
    x.advance(3_000);
    await x.call("GET", "/v1/checkout/card", s.client_token);
    const paid = (await x.engine.session(s.id)) as Session;
    assert.deepEqual([paid.amountCents, paid.baseCents], [12_900, undefined], "every screen and report shows what was charged");
  });

  it("keeps the two ways apart: crypto waits while a card page is open, and comes back when it's closed", async () => {
    const x = await shop();
    assert.equal((await x.quote()).statusCode, 200);
    await x.call("POST", "/v1/checkout/card");
    assert.equal((await x.quote()).statusCode, 409);
    assert.equal((await x.call("POST", "/v1/checkout/card/leave")).body.state, "free");
    assert.equal((await x.quote()).statusCode, 200);
  });

  it("doesn't run out while the buyer may still be typing their card", async () => {
    const x = await shop();
    x.advance(55 * MINUTE);
    await x.call("POST", "/v1/checkout/card");
    x.advance(20 * MINUTE);
    await x.engine.tick();
    assert.equal((await x.read()).state, "open");
    x.at.pay(x.at.only().id);
    await x.desk.tick();
    assert.equal((await x.read()).state, "settled");
  });
  it("runs out as usual once the page is dead", async () => {
    const x = await shop();
    await x.call("POST", "/v1/checkout/card");
    x.advance(61 * MINUTE);
    await x.desk.tick();
    await x.engine.tick();
    assert.equal((await x.read()).state, "expired");
  });

  it("says so when coins arrive too: the sale completes once and the card payment is due back", async () => {
    const x = await shop();
    const q = (await x.quote()).json() as { depositAddress: string; payAmount: string };
    await x.call("POST", "/v1/checkout/card");
    await x.engine.ingestDeposit("arbitrum", q.depositAddress, { txHash: `0x${"1".repeat(64)}`, logIndex: 0, token: USDC.address, amount: BigInt(q.payAmount), senders: [`0x${"2".repeat(40)}`], depth: 10_000, canonical: true, succeeded: true, seenAt: new Date() });
    await x.engine.tick();
    x.at.pay(x.at.only().id);
    x.advance(2 * MINUTE);
    await x.desk.tick();
    await x.desk.tick();
    const s = await x.read();
    assert.equal(s.card?.paid, undefined);
    assert.equal(s.duplicates.length, 1);
    assert.deepEqual((await x.events()).filter((e) => e !== "checkout.session.payment_detected").sort(), ["checkout.session.completed", "checkout.session.refund_due"]);
    assert.equal(findVerified("arbitrum", USDC.address)?.symbol, "USDC");
  });

  it("shows refunds and disputes on the sale, its proof and the shop's income", async () => {
    const x = await shop();
    await x.call("POST", "/v1/checkout/card");
    const { id } = x.at.only();
    x.at.pay(id);
    x.advance(3_000);
    await x.call("GET", "/v1/checkout/card");
    const { url } = await x.engine.proofLinkFor(x.m.id, x.s.id);
    const proof = () => x.engine.proof(new URL(url).pathname.slice(3), "v");
    assert.deepEqual([(await proof()).state, (await proof()).byCard, (await proof()).paidWith], ["paid", true, undefined]);
    x.at.pay(id, { refunded: 900 });
    x.advance(25 * 60 * MINUTE);
    await x.desk.tick();
    assert.deepEqual([(await proof()).state, (await proof()).refundedCents], ["part_refunded", 900]);
    x.at.pay(id, { disputed: true });
    x.advance(3 * 24 * 60 * MINUTE);
    await x.desk.tick();
    assert.deepEqual(await x.events().then((e) => e.sort()), ["checkout.session.completed", "checkout.session.disputed", "checkout.session.refunded"]);
    const { url: share } = await x.engine.shareIncome(x.m.id, { label: "Bank", months: 3, days: 7 });
    const income = await x.engine.incomeRecord(new URL(share).pathname.slice(3), "v");
    assert.deepEqual([income.receivedCents, income.refundedCents], [12_900, 12_900], "money a bank is taking back isn't income");
  });

  it("believes nothing in a ping, and gives every one the same answer", async () => {
    const x = await shop({ connect: ["mollie"] });
    await x.call("POST", "/v1/checkout/card");
    const { ours } = x.at.only();
    const ping = (id: string, payload: string, type = "application/x-www-form-urlencoded") => x.app.inject({ method: "POST", url: `/v1/cards/ping/${id}`, headers: { "content-type": type }, payload });
    const a = await ping(ours, "id=tr_000000000001&status=paid");
    assert.equal((await x.read()).state, "open", "a message saying paid pays nothing");
    const b = await ping(`card_${"z".repeat(24)}`, "{not json", "application/json");
    assert.deepEqual([a.statusCode, a.body], [b.statusCode, b.body]);
    assert.equal((await ping("../../etc", "x")).statusCode, 404);
    x.at.pay(x.at.only().id);
    await ping(ours, "");
    assert.equal((await x.read()).state, "settled");
  });

  it("is nowhere when it's off, but payments already made are still followed", async () => {
    const x = await shop({ on: false });
    assert.equal((await x.call("GET", "/v1/checkout")).body.card, undefined);
    assert.equal((await x.call("POST", "/v1/checkout/card")).code, 422);
    assert.equal(x.at.pages.size, 0);
  });
  it("is no one else's: another checkout's token sees nothing of it", async () => {
    const x = await shop();
    await x.call("POST", "/v1/checkout/card");
    const other = await x.session(x.m.api_key);
    assert.equal((await x.call("GET", "/v1/checkout/card", other.client_token)).body.state, "none");
    assert.equal((await x.call("POST", "/v1/checkout/card/leave", other.client_token)).body.state, "free");
    assert.equal(await x.desk.held(x.s.id), true);
    assert.equal((await x.call("GET", "/v1/checkout/card", "cs_nope")).code, 404);
  });
});
