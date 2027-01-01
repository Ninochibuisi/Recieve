import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { AesGcmSealer, type SqlClient } from "@recievr/engine";
import { CardDesk, CardError, MemoryCardStore, Mollie, SqlCardStore, Stripe, type CardNews, type CardStore } from "../src/index.js";
import { MK, Providers, SK } from "./providers.js";

const MINUTE = 60_000, DAY = 86_400_000;

async function sql(): Promise<{ store: CardStore; db: PGlite }> {
  const db = new PGlite();
  const wrap = (q: Pick<PGlite, "query">): SqlClient => ({ query: (t, p) => q.query(t, p ?? []) as never, transaction: (fn) => db.transaction((tx) => fn(wrap(tx as unknown as PGlite))) });
  const store = new SqlCardStore(wrap(db), new AesGcmSealer([["k1", Buffer.alloc(32, 7)]]));
  await store.migrate();
  await store.migrate();
  return { store, db };
}

async function shop(o: { store?: CardStore; live?: boolean; connect?: string[] } = {}) {
  const store = o.store ?? new MemoryCardStore();
  const at = new Providers();
  const news: (CardNews & { sessionId: string })[] = [];
  const alerts: string[] = [];
  const w = { t: Date.now(), deaf: false };
  const make = () => new CardDesk({
    store, providers: [new Stripe(at.fetch), new Mollie(at.fetch)], live: o.live ?? false, now: () => new Date(w.t),
    returnTo: (id) => `https://pay.test/?session=${id}`, pingUrl: (id) => `https://api.test/v1/cards/ping/${id}`,
    tell: async (sessionId, n) => { if (w.deaf) throw new Error("database away"); news.push({ sessionId, ...n }); },
    alert: (_s, t) => void alerts.push(t),
  });
  const desk = make();
  for (const p of o.connect ?? ["stripe", "mollie"]) (await desk.connect("mer_1", p, p === "stripe" ? SK : MK), (w.t += 1));
  at.calls.length = 0;
  at.pages.clear();
  const sale = { sessionId: "sess_1", merchantId: "mer_1", amountCents: 12_345, label: "Northwind: Order 7" };
  return { store, at, news, alerts, w, desk, make, sale, pass: (ms: number) => (w.t += ms) };
}
const code = (c: CardError["code"]) => (e: unknown) => e instanceof CardError && e.code === c;

describe("connecting an account", () => {
  it("takes only keys it should, and proves each one works", async () => {
    const { desk, at, store } = await shop({ connect: [] });
    for (const bad of ["", "hello", `sk_test_${"a".repeat(30)}`, `pk_test_${"a".repeat(30)}`, `rk_test_${"a".repeat(30)}\r\nx: y`]) await assert.rejects(desk.connect("mer_1", "stripe", bad), code("INVALID"), bad);
    await assert.rejects(desk.connect("mer_1", "stripe", SK.replace("test", "live")), /live key/);
    await assert.rejects(desk.connect("mer_1", "nobody", SK), code("NOT_FOUND"));
    assert.equal(at.calls.length, 0, "a key we don't take never leaves");
    at.trouble.stripe = "badkey";
    await assert.rejects(desk.connect("mer_1", "stripe", SK), code("INVALID"));
    at.trouble.stripe = "silent";
    await assert.rejects(desk.connect("mer_1", "stripe", SK), code("TRY_AGAIN"));
    at.trouble.stripe = "cant-close";
    await assert.rejects(desk.connect("mer_1", "stripe", SK), code("INVALID"));
    assert.deepEqual(await store.connections("mer_1"), []);
    at.trouble = {};
    at.pages.clear();
    await desk.connect("mer_1", "stripe", ` ${SK} `);
    assert.equal(at.open().length, 0, "the test page is closed again");
    assert.ok(!JSON.stringify(await desk.overview("mer_1")).includes(SK.slice(-8)), "never shown again");
  });
  it("refuses a test key on a live server", async () => {
    const { desk } = await shop({ live: true, connect: [] });
    await assert.rejects(desk.connect("mer_1", "mollie", MK), /test key/);
  });
  it("keeps the key unreadable in the database, tied to its business", async () => {
    const { store, db } = await sql();
    await shop({ store });
    const rows = (await db.query<{ data: unknown }>("select data from recievr_card_connections")).rows;
    assert.ok(rows.length === 2 && !JSON.stringify(rows).includes(SK) && !JSON.stringify(rows).includes(MK));
    await db.query("update recievr_card_connections set merchant_id = 'mer_2' where provider = 'stripe'");
    await assert.rejects(store.connections("mer_2"), /changed or moved/);
  });
});

for (const [where, make] of [["in memory", async () => new MemoryCardStore()], ["in the database", async () => (await sql()).store]] as const) {
  describe(`paying, ${where}`, () => {
    it("sends the buyer to the provider's page and believes only the provider's answer", async () => {
      const s = await shop({ store: await make() });
      const { url } = await s.desk.start(s.sale);
      const page = s.at.only();
      assert.match(url, /^https:\/\/checkout\.stripe\.com\//);
      assert.deepEqual([page.cents, page.method, page.label, page.back], [12_345, "card", "Northwind: Order 7", "https://pay.test/?session=sess_1&card=back"]);
      assert.equal(await s.desk.held("sess_1"), true);
      assert.equal(await s.desk.status("sess_1"), "open");
      assert.equal(s.news.length, 0);
      s.at.pay(page.id);
      s.pass(3_000);
      assert.equal(await s.desk.status("sess_1"), "paid");
      assert.deepEqual(s.news.map((n) => [n.sessionId, n.amountCents, n.provider]), [["sess_1", 12_345, "stripe"]]);
      assert.equal(await s.desk.held("sess_1"), false);
      await s.desk.status("sess_1");
      await s.desk.tick();
      assert.equal(s.news.length, 1, "told once");
    });
    it("makes one page however often, and however fast, it's asked", async () => {
      const s = await shop({ store: await make() });
      const all = await Promise.allSettled(Array.from({ length: 6 }, () => s.desk.start(s.sale)));
      assert.equal(s.at.pages.size, 1);
      assert.ok(all.some((r) => r.status === "fulfilled"));
      assert.ok(all.every((r) => r.status === "fulfilled" || code("TRY_AGAIN")(r.reason)));
      assert.match((await s.desk.start(s.sale)).url, new RegExp(s.at.only().id));
    });
    it("follows refunds and disputes after the sale, and says each once", async () => {
      const s = await shop({ store: await make() });
      await s.desk.start(s.sale);
      const { id } = s.at.only();
      s.at.pay(id);
      s.pass(3_000);
      await s.desk.status("sess_1");
      s.at.pay(id, { refunded: 2_000 });
      s.pass(DAY + MINUTE);
      await s.desk.tick();
      s.at.pay(id, { disputed: true });
      s.pass(3 * DAY);
      await s.desk.tick();
      await s.desk.tick();
      assert.deepEqual(s.news.map((n) => [n.refundedCents, n.disputed]), [[0, false], [2_000, false], [2_000, true]]);
      assert.deepEqual((await s.desk.overview("mer_1")).disputes, { paid: 1, disputed: 1, warn: true });
      s.at.calls.length = 0;
      for (let d = 0; d < 200; d++) (s.pass(DAY), await s.desk.tick());
      assert.ok(s.at.calls.length > 5 && s.at.calls.length < 15, `asked ${s.at.calls.length} times over 200 days`);
    });
    it("keeps the key until an open payment ends, then drops it", async () => {
      const s = await shop({ store: await make() });
      await s.desk.start(s.sale);
      await s.desk.disconnect("mer_1", "stripe");
      assert.equal((await s.desk.overview("mer_1")).providers[0]?.state, "off");
      assert.equal((await s.store.connections("mer_1")).length, 2);
      s.at.pay(s.at.only().id);
      s.pass(2 * MINUTE);
      await s.desk.tick();
      assert.equal(s.news.length, 1, "the buyer who was paying is still counted");
      assert.deepEqual((await s.store.connections("mer_1")).map((c) => c.provider), ["mollie"]);
    });
  });
}

describe("never charged twice", () => {
  it("tries the next provider freely before the buyer is given a page", async () => {
    for (const t of ["silent", "refuse", "busy", "garbage", "silent-after"] as const) {
      const s = await shop();
      s.at.trouble.stripe = t;
      const { url } = await s.desk.start(s.sale);
      assert.match(url, /mollie\.com/, t);
      assert.equal((await s.store.connections("mer_1")).some((c) => c.broken), false, t);
    }
  });
  it("stops offering an account whose key is turned away", async () => {
    const s = await shop({ connect: ["stripe"] });
    s.at.trouble.stripe = "badkey";
    await assert.rejects(s.desk.start(s.sale), code("TRY_AGAIN"));
    assert.equal(await s.desk.offered("mer_1", 5_000), null);
    assert.equal((await s.desk.overview("mer_1")).providers[0]?.state, "broken");
    assert.equal(await s.desk.held("sess_1"), false, "the sale is free again");
  });
  it("lets the buyer pay another way only once the page is certainly dead", async () => {
    const s = await shop();
    await s.desk.start(s.sale);
    for (const t of ["silent", "busy", "garbage", "cant-close"] as const) {
      s.at.trouble.stripe = t;
      await assert.rejects(s.desk.leave("sess_1"), code("STILL_OPEN"), t);
      assert.equal(await s.desk.held("sess_1"), true, t);
    }
    s.at.trouble = {};
    assert.equal(await s.desk.leave("sess_1"), "free");
    assert.equal(s.at.only().status, "dead");
    await s.desk.start(s.sale);
    assert.equal(s.at.open().length, 1);
  });
  it("finds out it was paid when the buyer tries to leave", async () => {
    const s = await shop();
    await s.desk.start(s.sale);
    s.at.pay(s.at.only().id);
    assert.equal(await s.desk.leave("sess_1"), "paid");
    assert.equal(s.news.length, 1);
  });
  it("waits for a page that can't be closed from here", async () => {
    const s = await shop({ connect: ["mollie"] });
    await s.desk.start(s.sale);
    await assert.rejects(s.desk.leave("sess_1"), code("STILL_OPEN"));
    s.pass(40 * MINUTE);
    await s.desk.tick();
    assert.equal(await s.desk.held("sess_1"), true, "our clock running out proves nothing");
    s.at.only().status = "dead";
    s.pass(2 * MINUTE);
    await s.desk.tick();
    assert.equal(await s.desk.held("sess_1"), false);
  });
  it("counts nothing that isn't exactly what was asked for", async () => {
    for (const [why, wrong] of Object.entries({ "less money": { cents: 12_344 }, "another currency": { currency: "JPY" }, "someone else's payment": { ours: "card_other" }, "real money on a test server": { live: true } })) {
      const s = await shop();
      await s.desk.start(s.sale);
      s.at.pay(s.at.only().id, wrong);
      s.pass(2 * MINUTE);
      await s.desk.tick();
      s.pass(2 * DAY);
      await s.desk.tick();
      assert.equal(s.news.length, 0, why);
      assert.equal(s.alerts.length, 1, `${why}: a person is told, once`);
      assert.equal(await s.desk.held("sess_1"), true, `${why}: nothing else is taken meanwhile`);
    }
  });
});

describe("when things break", () => {
  it("a server that stops while starting leaves the sale free, and no page anyone has", async () => {
    const s = await shop();
    await s.store.add({ id: "card_x", sessionId: "sess_1", merchantId: "mer_1", provider: "stripe", amountCents: 1, state: "starting", createdAt: new Date(s.w.t), until: new Date(s.w.t + 31 * MINUTE), nextLook: new Date(s.w.t + 2 * MINUTE), refundedCents: 0, disputed: false, looks: 0 });
    await assert.rejects(s.desk.start(s.sale), code("TRY_AGAIN"));
    s.pass(2 * MINUTE);
    await s.desk.tick();
    assert.equal(await s.desk.held("sess_1"), false);
  });
  it("tells the sale a minute later when it couldn't be told at once, and holds it until then", async () => {
    const s = await shop();
    await s.desk.start(s.sale);
    s.at.pay(s.at.only().id);
    s.w.deaf = true;
    s.pass(2 * MINUTE);
    assert.deepEqual(await s.desk.tick(), { failed: 1 });
    assert.equal(await s.desk.held("sess_1"), true);
    s.w.deaf = false;
    s.pass(MINUTE);
    await s.make().tick();
    assert.equal(s.news.length, 1);
    assert.equal(await s.desk.held("sess_1"), false);
  });
  it("hears about a payment nobody came back from, and asks gently while a page sits open", async () => {
    const s = await shop();
    await s.desk.start(s.sale);
    s.at.calls.length = 0;
    for (let i = 0; i < 20; i++) await s.desk.status("sess_1");
    assert.equal(s.at.calls.length, 1, "twenty looks from the page, one question to the provider");
    s.at.pay(s.at.only().id);
    s.pass(2 * MINUTE);
    await s.desk.tick();
    assert.equal(s.news.length, 1);
  });
  it("sends the key only to its own provider, and never in an address or an error", async () => {
    const s = await shop();
    await s.desk.start(s.sale);
    s.at.trouble = { stripe: "silent", mollie: "silent" };
    const e = await s.desk.start({ ...s.sale, sessionId: "sess_2" }).catch((e: Error) => e);
    for (const c of s.at.calls) {
      assert.equal(c.auth, `Bearer ${new URL(c.url).hostname === "api.stripe.com" ? SK : MK}`);
      assert.ok(!c.url.includes(SK) && !c.url.includes(MK) && !c.body.includes(SK) && !c.body.includes(MK));
    }
    assert.ok(e instanceof Error && !`${e.message}${e.stack}`.includes(SK));
  });
  it("won't send a buyer to a page that isn't the provider's", async () => {
    for (const url of ["https://checkout.stripe.com.evil.test/x", "http://checkout.stripe.com/x", "https://evilstripe.com/x", "javascript:alert(1)", "https://a:b@checkout.stripe.com/x", null]) {
      const bad = new Stripe(async () => ({ status: 200, text: async () => JSON.stringify({ id: "cs_test_0123456789ab", url }) }));
      await assert.rejects(bad.create(SK, { id: "card_1", amountCents: 100, label: "x", until: new Date(), returnTo: "https://pay.test/" }), /isn't its own/, String(url));
    }
  });
});
