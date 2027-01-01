import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { encodeHoldPay, encodeHoldResolve, encodeHoldGiveBack } from "@recievr/chain";
import { AesGcmSealer, type SqlClient } from "@recievr/engine";
import { HOLD_LIMITS, HoldError, SqlHoldStore, type HoldStore } from "../src/index.js";
import { $, BUYER, DAY, RESOLVER, SHOP, STRANGER, TREASURY, street } from "./street.js";

async function sql(): Promise<{ store: HoldStore; db: PGlite }> {
  const db = new PGlite();
  const wrap = (q: Pick<PGlite, "query">): SqlClient => ({ query: (t, p) => q.query(t, p ?? []) as never, transaction: (fn) => db.transaction((tx) => fn(wrap(tx as unknown as PGlite))) });
  const store = new SqlHoldStore(wrap(db), new AesGcmSealer([["k1", Buffer.alloc(32, 7)]]));
  await store.migrate();
  await store.migrate();
  return { store, db };
}
const code = (c: HoldError["code"]) => (e: unknown) => e instanceof HoldError && e.code === c;

for (const where of ["in memory", "in the database"] as const) {
  const open = async () => street(where === "in memory" ? {} : { store: (await sql()).store });
  describe(`a protected payment, ${where}`, () => {
    it("paid, sent, arrived: the shop gets it less 1%, and each step is told once", async () => {
      const w = await open();
      const s = await w.paid();
      assert.equal(await w.bal(SHOP), 0n);
      await w.desk.sent("mer_1", s.sessionId, "DHL 123");
      await w.look();
      assert.equal((await w.desk.view(s.sessionId))?.canObject, true);
      assert.ok((await w.press(s, "accept")).ok);
      await w.look();
      await w.look();
      assert.equal(await w.bal(SHOP), $(99));
      assert.deepEqual(w.news.map((n) => n.stage), ["held", "sent", "paid"]);
      assert.deepEqual([w.news[2]?.fee, w.news[2]?.paidCents, w.news[2]?.returnedCents], [$(1), 10_000, 0]);
      const row = await w.store.forSession(s.sessionId);
      assert.deepEqual([row?.email, row?.link], [undefined, undefined], "the buyer's email and way in are gone");
    });
    it("never sent: it all goes back by itself", async () => {
      const w = await open();
      const s = await w.paid();
      w.wait(5 * DAY + 200);
      await w.desk.tick();
      await w.look();
      assert.equal(await w.bal(BUYER), $(10_000));
      assert.deepEqual([w.news.at(-1)?.stage, w.news.at(-1)?.returnedCents], ["returned", 10_000]);
      await assert.rejects(w.desk.sent("mer_1", s.sessionId, ""), code("NOT_FOUND"));
    });
    it("sent and no word: the shop is paid when the buyer's time is up, not a minute before", async () => {
      const w = await open();
      const s = await w.paid();
      await w.desk.sent("mer_1", s.sessionId, "");
      await w.look();
      w.wait(3 * DAY - 300);
      await w.desk.tick();
      assert.equal(await w.bal(SHOP), 0n);
      w.wait(600);
      await w.desk.tick();
      await w.look();
      assert.equal(await w.bal(SHOP), $(99));
    });
    it("disputed: both write, our team chooses after a day, and only the group wallet moves it", async () => {
      const w = await open();
      const s = await w.paid();
      await w.desk.sent("mer_1", s.sessionId, "");
      await w.look();
      assert.ok((await w.press(s, "dispute")).ok);
      await w.look();
      await w.desk.say(s.sessionId, "buyer", "The box was <b>empty</b>\u202e");
      await w.desk.say(s.sessionId, "shop", "We weighed it: 2.1 kg");
      const [d] = await w.desk.disputes();
      assert.deepEqual(d?.hold.notes.map((n) => [n.from, n.text]), [["buyer", "The box was <b>empty</b>"], ["shop", "We weighed it: 2.1 kg"]]);
      const id = d!.hold.id;
      await assert.rejects(w.desk.decide(id, 5_000, "ana@recievr.test", "half was missing"), code("WAIT"));
      w.wait(DAY + 60);
      await assert.rejects(w.desk.decide(id, 5_000, "both@recievr.test", "half was missing"), code("FORBIDDEN"));
      for (const bad of [-1, 10_001, 0.5]) await assert.rejects(w.desk.decide(id, bad, "ana@recievr.test", "x"), code("INVALID"));
      await w.desk.decide(id, 5_000, "ana@recievr.test", "half was missing");
      assert.equal(await w.bal(w.contract), $(100), "deciding moves nothing");
      const [e] = await w.desk.disputes();
      assert.equal(e?.call?.data, encodeHoldResolve(id, $(50)));
      assert.equal((await w.run(STRANGER, w.contract, e!.call!.data)).error, "resolver only");
      assert.ok((await w.run(RESOLVER, w.contract, e!.call!.data)).ok);
      await w.look();
      assert.deepEqual([w.news.at(-1)?.stage, w.news.at(-1)?.paidCents, w.news.at(-1)?.returnedCents], ["paid", 5_000, 5_000]);
      assert.deepEqual(await w.desk.disputes(), []);
    });
    it("limits what one wallet can have waiting, and how many problems it can have open", async () => {
      const w = await open();
      await assert.rejects(w.desk.start(w.sale({ amountCents: HOLD_LIMITS.paymentCents + 1 }), BUYER, "a@b.test", "x"), code("LIMIT"));
      const two = [await w.paid(), await w.paid()];
      for (const s of two) await w.desk.sent("mer_1", s.sessionId, "");
      await w.look();
      for (const s of two) await w.press(s, "dispute");
      await w.look();
      await assert.rejects(w.desk.start(w.sale(), BUYER, "a@b.test", "x"), code("LIMIT"));
      await w.desk.start(w.sale(), STRANGER, "a@b.test", "x");
      const v = await open();
      for (let i = 0; i < 4; i++) await v.paid(v.sale({ amountCents: 125_000, units: $(1_250) }));
      await assert.rejects(v.desk.start(v.sale(), BUYER, "a@b.test", "x"), code("LIMIT"));
    });
  });
}

describe("lies and damage", () => {
  it("believes nothing one provider says alone", async () => {
    const w = await street();
    const s = w.sale();
    const tx = await w.desk.start(s, BUYER, "a@b.test", "x");
    // One provider makes up a payment that never happened.
    await w.paid(w.sale());
    w.net.lie = (m, a) => (m === "eth_call" ? `0x${"00".repeat(12)}${BUYER.slice(2)}${"00".repeat(12)}${SHOP.slice(2)}${$(100).toString(16).padStart(64, "0")}${"0".repeat(64 * 3 - 1)}1${"1".padStart(64, "0")}${s.ref.slice(2)}` : a);
    w.news.length = 0;
    assert.ok((await w.look()).failed > 0);
    assert.equal(w.news.length, 0);
    w.net.lie = (m, a) => (m === "eth_getLogs" ? [] : a);
    await w.sign(BUYER, tx);
    await w.look();
    await w.press(s, "accept");
    await w.look();
    assert.ok(!w.news.some((n) => n.stage === "paid"), "one provider hiding how it ended isn't an answer");
    w.net.lie = null;
    await w.look();
    await w.look();
    assert.equal(w.news.filter((n) => n.stage === "paid").length, 1);
  });
  it("isn't paid by a wallet that sends the contract something else under the same order", async () => {
    for (const [why, change] of Object.entries({ "one cent": { amount: 10_000n }, "to themselves": { merchant: STRANGER }, "longer to object": { checkTime: 30 * DAY } })) {
      const w = await street();
      const s = w.sale();
      const tx = await w.desk.start(s, BUYER, "a@b.test", "x");
      const row = (await w.store.forSession(s.sessionId))!;
      await w.sign(BUYER, { ...tx, data: encodeHoldPay({ ref: row.ref, merchant: row.merchant, amount: row.units, sendBy: row.sendBy, checkTime: row.checkTime, ...change }) });
      await w.look();
      assert.equal(w.news.length, 0, why);
      assert.equal(await w.desk.view(s.sessionId), null, why);
      assert.equal(await w.desk.held(s.sessionId), false, `${why}: the order can still be paid properly`);
    }
  });
  it("gives the same wallet the same payment to sign, so it can only ever pay once", async () => {
    const w = await street();
    const s = w.sale();
    const a = await w.desk.start(s, BUYER, "a@b.test", "x");
    w.wait(300);
    const b = await w.desk.start(s, BUYER, "a@b.test", "x");
    assert.deepEqual(a, b);
    assert.ok((await w.sign(BUYER, a)).ok);
    assert.equal((await w.sign(BUYER, b)).error, "already paid");
    await w.look();
    await assert.rejects(w.desk.start(s, BUYER, "a@b.test", "x"), code("TOO_LATE"));
  });
  it("still finds a payment the wallet sent hours after the page was closed", async () => {
    const w = await street();
    const s = w.sale();
    const tx = await w.desk.start(s, BUYER, "a@b.test", "x");
    w.wait(20 * 60);
    await w.desk.tick();
    assert.equal(await w.desk.held(s.sessionId), false, "the checkout is free again meanwhile");
    w.wait(6 * 3600);
    await w.sign(BUYER, tx);
    w.wait(6 * 3600);
    await w.desk.tick();
    assert.equal(w.news[0]?.stage, "held");
  });
  it("survives a server that stops before the sale is told, and a mail that fails", async () => {
    const w = await street();
    const s = w.sale();
    await w.sign(BUYER, await w.desk.start(s, BUYER, "a@b.test", "https://x#t"));
    w.net.deaf = w.net.mailDown = true;
    assert.deepEqual(await w.look(), { failed: 1 });
    w.net.deaf = w.net.mailDown = false;
    await w.make().tick();
    w.wait(70);
    await w.make().tick();
    assert.deepEqual(w.news.map((n) => n.stage), ["held"]);
    assert.equal(w.mails.filter((m) => m.to === "a@b.test").length, 1);
  });
  it("reminds each side a day before their time runs out, once", async () => {
    const w = await street();
    const s = await w.paid();
    w.wait(4 * DAY + 3600);
    await w.desk.tick();
    await w.look();
    assert.equal(w.mails.filter((m) => m.to === "mer_1" && /by tomorrow/.test(m.subject)).length, 1);
    await w.desk.sent("mer_1", s.sessionId, "");
    await w.look();
    w.wait(2 * DAY + 3600);
    await w.desk.tick();
    for (let i = 0; i < 3; i++) (w.wait(3600), await w.desk.tick());
    assert.equal(w.mails.filter((m) => m.to === "buyer@x.test" && /^Last day/.test(m.subject)).length, 1);
    assert.ok(w.mails.filter((m) => m.to === "buyer@x.test").every((m) => m.text.includes("#cs_secret")), "every one has their way back in");
    assert.ok(w.mails.filter((m) => m.to === "mer_1").every((m) => !m.text.includes("cs_secret")), "the shop never gets it");
  });
  it("lets the shop give it back, and nobody else press anyone's button", async () => {
    const w = await street();
    const s = await w.paid();
    await assert.rejects(w.desk.sent("mer_2", s.sessionId, ""), code("NOT_FOUND"));
    await assert.rejects(w.desk.call(s.sessionId, "dispute"), code("TOO_LATE"));
    await w.desk.sent("mer_1", s.sessionId, "");
    await w.look();
    for (const what of ["accept", "dispute"] as const) assert.equal((await w.press(s, what, STRANGER)).error, "not yours");
    const id = (await w.store.forSession(s.sessionId))!.id;
    assert.ok((await w.run(SHOP, w.contract, encodeHoldGiveBack(id))).ok);
    await w.look();
    assert.deepEqual([w.news.at(-1)?.stage, await w.bal(BUYER), await w.bal(TREASURY)], ["returned", $(10_000), 0n]);
  });
  it("turns away a wallet on the sanctions list, and keeps buyers unreadable in the database", async () => {
    const { store, db } = await sql();
    const w = await street({ store });
    await w.paid();
    const all = JSON.stringify((await db.query("select * from recievr_holds")).rows);
    for (const secret of [BUYER, BUYER.slice(2), "buyer@x.test", "cs_secret", "Northwind"]) assert.ok(!all.includes(secret), secret);
    w.net.blocked.add(STRANGER);
    await assert.rejects(w.desk.start(w.sale(), STRANGER, "a@b.test", "x"), code("FORBIDDEN"));
  });
});
