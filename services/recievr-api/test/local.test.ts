/**
 * Paying with local money end to end over HTTP: a real contract on a local chain, a partner's app that signs only what
 * it has checked, and the shop's own checkout. PEN tests are someone trying to cheat.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { VERIFIED_TOKENS } from "@recievr/core";
import { parsePaidLog } from "@recievr/chain";
import { signWebhook } from "@recievr/core";
import { checkAsk, fairAsk, LocalPartners, Mailbox, People, SqlLocalStore, type Ask, type IdAnswer } from "@recievr/local";
import { $, signWith, town } from "../../../packages/recievr-local/test/town.js";
import { LocalService } from "../src/local.js";
import { pgliteClient } from "../src/runtime.js";
import { harness } from "./harness.js";

const USDC = VERIFIED_TOKENS.find((t) => t.chain === "ethereum" && t.symbol === "USDC")!.address;
const SHOP = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const NAME = "Maria da Silva Souza";
const BANK = "whsec_bank";

async function world(opts: { checked?: boolean } = {}) {
  const store = new SqlLocalStore(pgliteClient(new PGlite()));
  await store.migrate();
  let box: Mailbox;
  const t = await town({ store, dollarAt: USDC, partners: { reserve: (p, a) => box.reserve(p, a), received: (p, a) => box.received(p, a) } });
  /** The partner's app looks whenever the customer's side waits. */
  let app: () => Promise<void> = async () => {};
  box = new Mailbox(store, t.now, { waitMs: 900, lookMs: 300, sleep: () => app() });
  const at = { chain: "ethereum" as const, address: t.contract, token: USDC };
  let service!: LocalService;
  const id = { answer: (opts.checked === false ? { state: "no" } : { state: "yes", person: "human-1", name: NAME, clear: true }) as IdAnswer };
  const people = new People({ store, now: t.now, service: { start: async (ref) => ({ url: `https://id.example/${ref}` }), read: async () => id.answer } });
  const partners = new LocalPartners({ store, countries: { BR: t.here }, funds: t.fundsOf, pepper: "p".repeat(40), now: t.now });
  const h = await harness({
    local: { at, held: (id) => LocalService.held(store, id), service: (engine) => (service = new LocalService({ engine, desk: t.desk, store, people, checkoutUrl: (s) => `https://pay.recievr.test/?session=${s}`, bankFeeds: { "test-bank": [BANK] }, partners, partnerOrigin: "https://partners.recievr.test", funds: t.fundsOf, market: async () => t.net.market, countries: { BR: t.here }, decimals: 6, now: t.now })) },
  });
  const m = await h.merchant("Shop", SHOP, { settlement: { chain: "ethereum", symbol: "USDC", address: SHOP } });
  h.advance(t.now().getTime() - Date.now() + 25 * 3_600_000); // Past the hold on a new payout address.
  await t.addPartner(1);
  const key = await partners.newKey("p1");
  const auth = { authorization: `Bearer ${key}` };
  const ask = async (method: "GET" | "POST", url: string, headers: Record<string, string>, payload?: object) => {
    const r = await h.app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
    return { code: r.statusCode, body: r.json() };
  };
  const partner = (method: "GET" | "POST", url: string, payload?: object) => ask(method, `/v1/partner/${url}`, auth, payload);
  /** As a real app would: read the question, check it, sign it. */
  const revive = (a: any): Ask => ({ ...a, localAmount: BigInt(a.localAmount), terms: { ...a.terms, amount: BigInt(a.terms.amount) } });
  const answer = async () => {
    for (const raw of (await partner("GET", "asks")).body.data) {
      const a = revive(raw);
      if (checkAsk(a, { chain: "ethereum", address: t.contract }, a.kind)) await partner("POST", `asks/${raw.id}`, { signature: signWith(t.keyFor(1), a.digest) });
    }
  };
  app = answer;
  const checkout = async () => {
    const r = await h.app.inject({ method: "POST", url: "/v1/sessions", headers: { authorization: `Bearer ${m.api_key}`, "idempotency-key": `idem-${Math.random()}` }, payload: { amount_cents: 2_000, reference: "Bag" } });
    const s = r.json() as { id: string; client_token: string };
    const as = { "x-checkout-token": s.client_token };
    return { id: s.id, go: (method: "GET" | "POST", url: string, payload?: object) => ask(method, `/v1/checkout${url}`, as, payload) };
  };
  /** What the payment watcher does with the contract's events. */
  const watch = async (depth = 200) => {
    for (const [i, l] of t.logs.entries()) {
      const hash = `0x${"b".repeat(64)}`;
      const e = parsePaidLog("ethereum", { ...l, blockNumber: "0x1", blockHash: hash, transactionHash: `0x${String(i).padStart(64, "0")}`, logIndex: "0x0" }, depth, hash, true);
      if (e) await h.engine.ingestRouterEvent(e);
    }
    await h.engine.tick();
  };
  /** A bank feed's own message about money that arrived. */
  const bank = async (o: any, over: object = {}, sign = { secret: BANK, at: t.now() }) => {
    const body = JSON.stringify({ id: `b-${Math.random()}`, account: "0000000001", amount: o.amount, currency: "BRL", sender: NAME.toUpperCase(), text: `PIX ${o.pay_to?.code ?? ""}`, at: t.now().toISOString(), ...over });
    const r = await h.app.inject({ method: "POST", url: "/v1/local/bank/test-bank", headers: { "content-type": "application/json", "recievr-signature": signWebhook(sign.secret, body, Math.floor(sign.at.getTime() / 1000)) }, payload: body });
    return { code: r.statusCode, body: r.json(), again: () => h.app.inject({ method: "POST", url: "/v1/local/bank/test-bank", headers: r.raw.req.headers as never, payload: body }) };
  };
  return { bank, id, t, h, store, service, partners, m, key, partner, ask, checkout, watch, setApp: (f: () => Promise<void>) => (app = f), answer, revive };
}
type World = Awaited<ReturnType<typeof world>>;
const prove = (c: Awaited<ReturnType<World["checkout"]>>) => c.go("POST", "/local/person");
const start = async (c: Awaited<ReturnType<World["checkout"]>>) => {
  await prove(c);
  return c.go("POST", "/local", { country: "BR", agreed: "99999999" });
};
const arrival = (w: World, o: any, over: object = {}) => ({ id: `in-${Math.random()}`, amount: o.amount, currency: "BRL", sender: NAME.toUpperCase(), text: `PIX ${o.pay_to.code}`, at: w.t.now().toISOString(), ...over });

test("a customer pays in reais, the partner's app confirms, and the shop's checkout completes on the real payment", async () => {
  const w = await world();
  const c = await w.checkout();
  const p = await c.go("GET", "/local/price?country=BR");
  assert.equal(p.body.price.amount, "10980");
  await prove(c);
  const first = await c.go("POST", "/local", { country: "BR", agreed: p.body.price.amount });
  assert.equal(first.code, 201, JSON.stringify(first.body));
  assert.equal(first.body.pay_to, undefined, "no account until the dollars are seen locked");
  const o = (await c.go("GET", "/local")).body;
  assert.equal(o.step, "pay");
  assert.equal(o.pay_to.holder, "Partner 1");
  assert.equal((await c.go("POST", "/local/sent")).body.step, "checking");
  assert.equal((await w.partner("GET", "orders")).body.data[0].from, NAME);
  assert.equal((await w.partner("POST", "arrivals", arrival(w, o))).body.result, "matched");
  assert.equal(await w.t.bal(SHOP), 0n, "matching alone pays nobody: the partner hasn't signed");
  await w.answer();
  assert.equal(await w.t.bal(SHOP), $(19.8));
  assert.equal((await c.go("GET", "/local")).body.step, "paid");
  assert.equal((await c.go("GET", "/status")).body.state, "awaiting_payment", "our own record isn't enough");
  await w.watch(2);
  assert.equal((await c.go("GET", "/status")).body.state, "confirming");
  await w.watch();
  assert.equal((await c.go("GET", "/status")).body.state, "settled");
});

test("one checkout is paid one way: no crypto while a local payment is open, and it can't run out under a dispute", async () => {
  const w = await world();
  const c = await w.checkout();
  await start(c);
  const o = (await c.go("GET", "/local")).body;
  const quote = () => c.go("POST", "/quote", { option_id: `arbitrum:${VERIFIED_TOKENS.find((t) => t.chain === "arbitrum" && t.symbol === "USDC")!.address}`, mode: "deposit" });
  const q = await quote();
  assert.equal(q.code, 409);
  assert.match(q.body.error.message, /twice/);
  assert.equal((await start(c)).code, 409);
  // Paid from someone else's account: a person has to look, long after the checkout would have ended.
  assert.equal((await w.partner("POST", "arrivals", arrival(w, o, { sender: "JOSE PEREIRA LIMA" }))).body.result, "send_back");
  w.h.advance(3 * 86_400_000);
  await w.watch();
  assert.equal((await c.go("GET", "/status")).body.state, "awaiting_payment");
  await w.t.wait(3 * 86_400);
  const id = (await w.store.forCheckout(c.id))!.id;
  const r = await w.t.resolve(id, true);
  assert.ok(r.ok, r.error);
  w.t.logs.push(...r.logs);
  await w.watch();
  assert.equal((await c.go("GET", "/status")).body.state, "settled", "a late decision still completes the order");
});

test("nobody can take it, or the customer never pays: the checkout is free to be paid another way, and then ends", async () => {
  const w = await world();
  const c = await w.checkout();
  w.setApp(async () => {});
  const r = await start(c);
  assert.equal(r.code, 503);
  assert.match(r.body.error.message, /another way/);
  w.setApp(w.answer);
  assert.equal((await start(c)).code, 201, "tried again at once");
  await c.go("GET", "/local");
  await w.t.wait(3_600 * 2);
  await w.service.tick();
  await w.service.tick();
  assert.equal((await c.go("GET", "/local")).body.step, "ended");
  assert.equal((await w.t.funds(1)).held, 0n);
  w.h.advance(2 * 3_600_000);
  await w.h.engine.tick();
  assert.equal((await c.go("GET", "/status")).body.state, "expired");
});

test("PEN: without a checked identity nobody is shown a price they can take or an account", async () => {
  const w = await world({ checked: false });
  const c = await w.checkout();
  const r = await start(c);
  assert.equal(r.code, 403);
  assert.equal(r.body.error.code, "ID_NEEDED");
  assert.equal((await c.go("GET", "/local")).code, 404);
});

test("PEN: a hijacked server can't get a partner's app to sign something other than what it shows", async () => {
  const w = await world();
  const c = await w.checkout();
  let seen: Ask | null = null;
  w.setApp(async () => {
    const raw = (await w.partner("GET", "asks")).body.data[0];
    if (raw) seen = w.revive(raw);
    await w.answer();
  });
  await start(c);
  const a = seen as unknown as Ask;
  const home = { chain: "ethereum" as const, address: w.t.contract };
  assert.equal(checkAsk(a, home, "reserve"), true);
  const thief = "0x000000000000000000000000000000000000dEaD";
  assert.equal(checkAsk({ ...a, terms: { ...a.terms, merchant: thief } }, home, "reserve"), false, "another business");
  assert.equal(checkAsk({ ...a, terms: { ...a.terms, amount: a.terms.amount * 10n } }, home, "reserve"), false, "more dollars");
  assert.equal(checkAsk({ ...a, localAmount: a.localAmount * 2n }, home, "reserve"), false, "a nicer local amount");
  assert.equal(checkAsk({ ...a, account: { ...a.account, number: "1" } }, home, "reserve"), false, "another account");
  assert.equal(checkAsk({ ...a, contract: { ...a.contract, address: thief } }, home, "reserve"), false, "another contract");
  assert.equal(checkAsk({ ...a, kind: "received" }, home, "received"), false, "a reservation dressed as a confirmation");
  const { localReceivedDigest } = await import("@recievr/chain");
  assert.equal(checkAsk({ ...a, digest: localReceivedDigest(home, a.digest) }, home, "reserve"), false, "a confirmation dressed as a reservation");
});

test("PEN: one partner can't read or answer another's questions, and an old key is dead", async () => {
  const w = await world();
  await w.t.addPartner(2, { rate: 5_530_000 });
  const other = { authorization: `Bearer ${await w.partners.newKey("p2")}` };
  const c = await w.checkout();
  let tried: number[] = [];
  w.setApp(async () => {
    const mine = (await w.partner("GET", "asks")).body.data;
    assert.equal((await w.ask("GET", "/v1/partner/asks", other)).body.data.length, 0);
    for (const a of mine) tried.push((await w.ask("POST", `/v1/partner/asks/${a.id}`, other, { signature: "" })).code);
    await w.answer();
  });
  assert.equal((await start(c)).code, 201);
  assert.deepEqual(tried, [404]);
  assert.equal((await w.ask("GET", "/v1/partner/orders", other)).body.data.length, 0);
  const old = { authorization: `Bearer ${w.key}` };
  await w.partners.newKey("p1");
  assert.equal((await w.ask("GET", "/v1/partner/asks", old)).code, 401);
  assert.equal((await w.ask("GET", "/v1/partner/asks", {})).code, 401);
});

test("PEN: another customer's checkout shows nothing of this one, and saying it was sent pays nobody", async () => {
  const w = await world();
  const [c, d] = [await w.checkout(), await w.checkout()];
  await start(c);
  await c.go("GET", "/local");
  assert.equal((await d.go("GET", "/local")).code, 404);
  assert.equal((await d.go("POST", "/local/sent")).code, 404);
  await c.go("POST", "/local/sent");
  await w.service.tick();
  await w.watch();
  assert.equal(await w.t.bal(SHOP), 0n);
  assert.equal((await c.go("GET", "/status")).body.state, "awaiting_payment");
});

test("the partner changes nothing by staying silent about a match, and the next tick finishes when they answer", async () => {
  const w = await world();
  const c = await w.checkout();
  await start(c);
  const o = (await c.go("GET", "/local")).body;
  await w.partner("POST", "arrivals", arrival(w, o));
  const q = (await w.partner("GET", "asks")).body.data[0];
  assert.equal(q.kind, "received");
  await w.partner("POST", `asks/${q.id}`, { signature: "" });
  assert.equal((await w.partner("GET", "asks")).body.data.length, 1, "still asked");
  await w.t.wait(120);
  await w.service.tick();
  await w.answer();
  assert.equal((await c.go("GET", "/local")).body.step, "paid");
});

test("a server without local payments has none of these routes", async () => {
  const h = await harness();
  for (const url of ["/v1/checkout/local", "/v1/checkout/local/price?country=BR", "/v1/partner/asks"]) assert.equal((await h.app.inject({ url })).statusCode, 404);
});

test("partners are added by us: own name, own wallet, a payment that can't be reversed, and a limit that holds", async () => {
  const w = await world();
  const good = { name: "Lucia Prado Lima", country: "BR", wallet: "0x90F79bf6EB2c4f870365E785982E1f101E93b906", accounts: [{ method: "pix", bank: "Banco Um", number: "lucia@example.com", holder: "LUCIA PRADO LIMA" }], limitCents: 1_000 };
  const no = (over: object, says: RegExp) => assert.rejects(w.partners.add({ ...good, ...over }), says);
  await no({ name: "L" }, /full name/);
  await no({ wallet: "0x12" }, /wallet address/);
  await no({ accounts: [{ ...good.accounts[0], method: "card" }] }, /reversed/);
  await no({ accounts: [{ ...good.accounts[0], holder: "JOSE PEREIRA" }] }, /own name/);
  const { partner, key } = await w.partners.add(good);
  await no({}, /already belongs/);
  await no({ wallet: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" }, /account already/);
  assert.equal((await w.partners.bySecret(key))!.id, partner.id);
  assert.ok(!JSON.stringify(await w.partners.list(), (_k, v) => (typeof v === "bigint" ? String(v) : v)).includes("keyHash"));
  await w.partners.set("p1", { limitCents: 1_000 });
  const c = await w.checkout();
  assert.equal((await start(c)).code, 503, "a 20 dollar order is over a 10 dollar limit");
  await w.partners.set("p1", { limitCents: null });
  assert.equal((await start(c)).code, 201);
  await assert.rejects(w.partners.set("p1", { status: "removed" }), /open payments/);
  await w.partners.set(partner.id, { status: "removed" });
  assert.equal(await w.partners.bySecret(key), null, "signed out");
  await assert.rejects(w.partners.set(partner.id, { status: "active" }), /can't come back/);
});

test("PEN: only the partner app's own address can call the partner routes from a browser", async () => {
  const w = await world();
  const go = (origin: string) => w.h.app.inject({ url: "/v1/partner/me", headers: { origin, authorization: `Bearer ${w.key}` } });
  const ok = await go("https://partners.recievr.test");
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.headers["access-control-allow-origin"], "https://partners.recievr.test");
  assert.equal(ok.json().funds.free, "2000000000");
  assert.equal((await go("https://evil.example")).statusCode, 403);
});

test("PEN: the app refuses a fair-looking question that isn't its own deal", async () => {
  const w = await world();
  let seen: Ask | null = null;
  w.setApp(async () => {
    const raw = (await w.partner("GET", "asks")).body.data[0];
    if (raw) seen = w.revive(raw);
  });
  await start(await w.checkout());
  const a = seen as unknown as Ask;
  const mine = { rate: 5_490_000, decimals: 6, accounts: [a.account], now: w.t.now() };
  assert.equal(fairAsk(a, mine), true);
  assert.equal(fairAsk(a, { ...mine, rate: 5_600_000 }), false, "below my price");
  assert.equal(fairAsk(a, { ...mine, accounts: [{ ...a.account, number: "other" }] }), false, "customers sent to someone else's account");
  assert.equal(fairAsk(a, { ...mine, now: new Date(w.t.now().getTime() - 2 * 3_600_000) }), false, "held too long");
});

test("PEN: junk on every partner and local payment route is refused, never a crash, and changes nothing", async () => {
  const w = await world();
  const c = await w.checkout();
  await start(c);
  const before = JSON.stringify(await w.store.allPartners(), (_k, v) => (typeof v === "bigint" ? String(v) : v));
  const held = await w.t.funds(1);
  const junk: unknown[] = [null, [], "x", 1, {}, { rate: -1 }, { rate: 1e400 }, { rate: "5" }, { signature: "0x" }, { signature: `0x${"g".repeat(130)}` }, { country: "br" }, { country: "BR", agreed: "-1" }, { country: "BR", agreed: "9".repeat(40) }, { __proto__: { x: 1 }, constructor: { prototype: { x: 1 } } }, { id: "1", amount: "-5", currency: "BRL", sender: "x", text: "", at: "now" }, { id: "1", amount: "5", currency: "BRL", sender: "x", text: "", at: "9999-01-01T00:00:00Z" }, { id: "1", amount: "5", currency: "BRL", sender: "x".repeat(5_000), text: "", at: w.t.now().toISOString() }, { x: "y".repeat(200_000) }];
  for (const url of ["rate", "arrivals", "asks/reserve_lo_00000001", "asks/received_lo_00000001", "asks/..%2f..%2fme"]) {
    for (const j of junk) {
      const r = await w.h.app.inject({ method: "POST", url: `/v1/partner/${url}`, headers: { authorization: `Bearer ${w.key}`, "content-type": "application/json" }, payload: JSON.stringify(j) });
      assert.ok(r.statusCode >= 400 && r.statusCode < 500, `${url} ${JSON.stringify(j)?.slice(0, 60)}: ${r.statusCode}`);
      assert.ok(!/at .*\.ts|select |insert /i.test(r.body), "nothing internal in the answer");
    }
  }
  for (const key of ["", "rclp_p1_x", `rclp_p1_${"A".repeat(43)}`, `rclp_nobody_${"A".repeat(43)}`, `${w.key}x`]) {
    for (const url of ["me", "asks", "orders"]) assert.equal((await w.ask("GET", `/v1/partner/${url}`, { authorization: `Bearer ${key}` })).code, 401);
  }
  assert.equal(JSON.stringify(await w.store.allPartners(), (_k, v) => (typeof v === "bigint" ? String(v) : v)), before);
  assert.deepEqual(await w.t.funds(1), held);
});

test("the checkout offers it only where it's open, and asks who you are before showing anyone's account", async () => {
  const w = await world();
  const c = await w.checkout();
  assert.deepEqual((await c.go("GET", "")).body.localMoney, { countries: [{ code: "BR", currency: "BRL", methods: ["pix"] }], open: false });
  assert.equal((await c.go("GET", "/local/person")).body.person, "needed");
  assert.equal((await c.go("POST", "/local", { country: "BR", agreed: "99999999" })).code, 403, "no name, no account");
  w.id.answer = { state: "waiting" };
  const go = await prove(c);
  assert.equal(go.code, 201);
  assert.match(go.body.url, /^https:\/\/id\.example\/id_/);
  assert.doesNotMatch(go.body.url, new RegExp(c.id), "the identity service isn't told which checkout");
  assert.equal((await c.go("GET", "/local/person")).body.person, "waiting");
  w.id.answer = { state: "yes", person: "human-1", name: NAME, clear: true };
  assert.equal((await c.go("GET", "/local/person")).body.person, "yes");
  assert.equal((await c.go("POST", "/local", { country: "BR", agreed: "99999999" })).code, 201);
  assert.equal((await c.go("GET", "")).body.localMoney.open, true, "a reload goes back to the payment");
});

test("PEN: a bank message counts only when it's signed, fresh and new", async () => {
  const w = await world();
  const c = await w.checkout();
  await start(c);
  const o = (await c.go("GET", "/local")).body;
  const stage = async () => (await w.store.forCheckout(c.id))?.stage;
  assert.equal((await w.bank(o, {}, { secret: "whsec_guess", at: w.t.now() })).code, 404);
  assert.equal((await w.bank(o, {}, { secret: BANK, at: new Date(w.t.now().getTime() - 301_000) })).code, 404, "a captured one is no use later");
  assert.equal((await w.bank(o, { amount: "1.5" })).code, 400);
  assert.equal((await w.bank(o, { amount: -5 })).code, 400);
  assert.equal((await w.bank(o, { account: "9999" })).body.result, "no_match");
  assert.equal(await stage(), "waiting");
  // A partner can't use up a real bank message's name by typing it first.
  await w.partner("POST", "arrivals", arrival(w, o, { id: "test-bank:real-1", amount: "1" }));
  const real = await w.bank(o, { id: "real-1" });
  assert.equal(real.body.result, "matched", "the bank's word outranks a wrong amount typed first");
  await w.answer();
  assert.equal(await w.t.bal(SHOP), $(19.8), "so typing a wrong amount can't keep a customer's money");
});

test("a signed bank message pays the shop with nobody typing anything, and the same one twice pays once", async () => {
  const w = await world();
  const c = await w.checkout();
  await start(c);
  const o = (await c.go("GET", "/local")).body;
  assert.equal((await w.bank(o, { id: "n-1" })).body.result, "matched");
  await w.answer();
  assert.equal(await w.t.bal(SHOP), $(19.8));
  assert.notEqual((await w.bank(o, { id: "n-1" })).body.result, "matched");
  await w.answer();
  assert.equal(await w.t.bal(SHOP), $(19.8));
});
