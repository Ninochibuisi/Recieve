/** A protected payment from the checkout to the shop's books, with the real contract underneath. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { settlementAsset } from "@recievr/core";
import { earningOf, type Session } from "@recievr/engine";
import { $, BUYER, DAY, STRANGER, street } from "../../../packages/recievr-hold/test/street.js";
import { HoldService } from "../src/hold.js";
import { ORIGIN, harness } from "./harness.js";

const USDC = settlementAsset("arbitrum", "USDC");
const PAYOUT = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

async function shop(o: { off?: boolean } = {}) {
  let h!: Awaited<ReturnType<typeof harness>>;
  const w = await street({ dollarAt: USDC.address, at: Math.floor(Date.now() / 1000), tell: (id, n) => h.engine.holdSeen(id, n) });
  h = await harness({ hold: { at: { chain: "arbitrum", address: w.contract, token: USDC.address }, held: (id) => w.desk.held(id), service: (e) => new HoldService(e, w.desk, ORIGIN) } });
  const m = await h.merchant();
  h.advance(25 * 3_600_000);
  w.wait(25 * 3_600);
  if (!o.off) await h.engine.updateMerchant(m.id, { settings: { protect: { sendDays: 5, checkDays: 3 } } });
  const s = await h.session(m.api_key);
  const call = async (method: "GET" | "POST", url: string, payload?: object) => {
    const r = await h.app.inject({ method, url, headers: { "x-checkout-token": s.client_token, origin: ORIGIN }, ...(payload ? { payload } : {}) });
    return { code: r.statusCode, body: r.json() };
  };
  const read = async () => (await h.engine.session(s.id)) as Session;
  const events = async () => (await h.engine.webhookLog(m.id)).map((x) => x.event.type).sort();
  const begin = (account = BUYER) => call("POST", "/v1/checkout/protect", { account, email: "buyer@x.test" });
  const pay = async () => {
    const t = await begin();
    assert.equal(t.code, 201, JSON.stringify(t.body));
    const r = await w.sign(BUYER, t.body);
    assert.ok(r.ok, r.error);
    await w.look();
  };
  return { ...h, w, m, s, call, read, events, begin, pay };
}

describe("protected payments", () => {
  it("offers it with its terms, and shows the shop nothing as theirs until the contract has paid them", async () => {
    const x = await shop();
    assert.deepEqual((await x.call("GET", "/v1/checkout")).body.protect, { offer: { option: `arbitrum:${USDC.address}`, sendDays: 5, checkDays: 3 } });
    await x.pay();
    let s = await x.read();
    assert.deepEqual([s.state, s.hold?.facts?.stage], ["paid", "held"]);
    assert.deepEqual(await x.events(), ["checkout.session.protected"], "told to send, not told it's theirs");
    assert.equal(earningOf(s, {}), null);
    const { url } = await x.engine.shareIncome(x.m.id, { label: "Bank", months: 3, days: 7 });
    const income = () => x.engine.incomeRecord(new URL(url).pathname.slice(3), "v");
    assert.equal((await income()).receivedCents, 0, "waiting money isn't income");
    await x.w.desk.sent(x.m.id, x.s.id, "DHL 9");
    await x.w.look();
    const t = (await x.call("POST", "/v1/checkout/protect/call", { what: "accept" })).body;
    assert.equal(t.payer.toLowerCase(), BUYER);
    assert.ok((await x.w.run(BUYER, t.to, t.data)).ok);
    await x.w.look();
    s = await x.read();
    assert.equal(s.state, "settled");
    assert.equal(await x.w.bal(PAYOUT), $(129) - $(1.29));
    assert.deepEqual([earningOf(s, {})?.amount, earningOf(s, {})?.held], [$(1.29), "treasury"]);
    assert.equal((await income()).receivedCents, 12_900);
    assert.deepEqual(await x.events(), ["checkout.session.completed", "checkout.session.protected"]);
  });
  it("went back: refunded everywhere, and never counted as a sale", async () => {
    const x = await shop();
    await x.pay();
    x.w.wait(5 * DAY + 300);
    await x.w.desk.tick();
    await x.w.look();
    assert.equal((await x.read()).state, "refunded");
    assert.deepEqual(await x.events(), ["checkout.session.protected", "checkout.session.refunded"]);
    assert.equal((await x.call("GET", "/v1/checkout")).body.protect.view.stage, "returned");
  });
  it("lets the buyer object from the receipt, and both sides be heard", async () => {
    const x = await shop();
    await x.pay();
    assert.equal((await x.call("POST", "/v1/checkout/protect/call", { what: "dispute" })).code, 409, "nothing to object to before it's sent");
    await x.w.desk.sent(x.m.id, x.s.id, "");
    await x.w.look();
    const t = (await x.call("POST", "/v1/checkout/protect/call", { what: "dispute" })).body;
    await x.w.run(BUYER, t.to, t.data);
    await x.w.look();
    assert.equal((await x.call("POST", "/v1/checkout/protect/say", { text: "Wrong size" })).body.view.notes[0].text, "Wrong size");
    assert.equal((await x.call("POST", "/v1/checkout/protect/say", { text: "x".repeat(1_001) })).code, 400);
    assert.deepEqual(await x.events(), ["checkout.session.disputed", "checkout.session.protected"]);
  });
  it("keeps other ways to pay waiting while the wallet is open, and lets the same buyer start again", async () => {
    const x = await shop();
    const a = await x.begin();
    assert.equal((await x.call("POST", "/v1/checkout/quote", { option_id: `arbitrum:${USDC.address}`, mode: "deposit" })).code, 409);
    assert.deepEqual((await x.begin()).body, a.body);
    x.advance(16 * 60_000);
    x.w.wait(16 * 60);
    assert.equal((await x.call("POST", "/v1/checkout/quote", { option_id: `arbitrum:${USDC.address}`, mode: "deposit" })).code, 200);
  });
  it("isn't there when the shop hasn't asked for it, and refuses bad input", async () => {
    const off = await shop({ off: true });
    assert.equal((await off.call("GET", "/v1/checkout")).body.protect, undefined);
    assert.equal((await off.begin()).code, 422);
    const x = await shop();
    for (const b of [{ account: "0x12", email: "a@b.test" }, { account: BUYER, email: "nope" }, { account: BUYER }]) assert.equal((await x.call("POST", "/v1/checkout/protect", b)).code, 400);
    x.w.net.blocked.add(STRANGER);
    await assert.rejects(x.engine.updateMerchant(x.m.id, { settings: { protect: { sendDays: 90, checkDays: 1 } } }), /days/);
  });
  it("a sale paid another way first isn't paid twice in silence", async () => {
    const x = await shop();
    const t = await x.begin();
    x.advance(16 * 60_000);
    x.w.wait(16 * 60);
    const q = (await x.call("POST", "/v1/checkout/quote", { option_id: `arbitrum:${USDC.address}`, mode: "deposit" })).body;
    await x.engine.ingestDeposit("arbitrum", q.depositAddress, { txHash: `0x${"1".repeat(64)}`, logIndex: 0, token: USDC.address, amount: BigInt(q.payAmount), senders: [`0x${"2".repeat(40)}`], depth: 10_000, canonical: true, succeeded: true, seenAt: new Date() });
    await x.engine.tick();
    await x.w.sign(BUYER, t.body);
    x.w.wait(700);
    await x.w.desk.tick();
    assert.ok((await x.events()).includes("checkout.session.refund_due"));
    assert.equal((await x.read()).hold?.facts, undefined);
  });
});
