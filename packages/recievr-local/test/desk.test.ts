/** Local payments from both sides, against the real contract. Tests named PEN are someone trying to cheat. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { AesGcmSealer, type SqlClient } from "@recievr/engine";
import { LocalError, sameName, SqlLocalStore, trustCents } from "../src/index.js";
import { $, SHOP, town } from "./town.js";

const refused = (code: LocalError["code"]) => (e: unknown) => e instanceof LocalError && e.code === code;

test("a customer pays in naira and the shop is paid in dollars, with nobody touching anything in between", async () => {
  const t = await town();
  await t.addPartner(1);
  const q = await t.desk.quote("NG", $(20));
  assert.equal(q!.localAmount, 2_920_000n, "20 dollars at 1,460 naira, in kobo");
  const o = await t.start();
  assert.equal(o.stage, "waiting");
  assert.equal(o.payTo!.holder, "Partner 1");
  assert.equal((await t.desk.iPaid(o.id, o.who.id)).stage, "checking");
  await t.wait(40);
  assert.equal(await t.desk.arrived("p1", t.notice(o)), "paid");
  assert.equal((await t.desk.status(o.id, o.who.id)).stage, "paid");
  assert.equal(await t.bal(SHOP), $(19.8));
  assert.equal((await t.store.partner("p1"))!.done, 151);
  assert.deepEqual(t.alerts, []);
});

test("no bank details until the dollars are seen locked; if they never are, the customer can move on and nothing is left locked", async () => {
  const t = await town();
  await t.addPartner(1);
  await t.addPartner(2, { rate: 147_000 });
  t.net.down = true;
  const o = await t.start();
  assert.equal(o.stage, "reserving");
  assert.equal(o.payTo, undefined);
  await assert.rejects(t.start({ buyer: o.who }), refused("BUSY"));
  await t.wait(100);
  assert.equal((await t.desk.status(o.id, o.who.id)).stage, "letgo");
  t.net.down = false;
  const again = await t.start({ buyer: o.who });
  assert.equal(again.payTo!.holder, "Partner 2", "someone else this time");
  // The first lock lands late, after we gave up on it.
  const first = (await t.store.order(o.id))!;
  const { encodeLocalReserve } = await import("@recievr/chain");
  assert.ok((await t.c.raw(SHOP, t.contract, encodeLocalReserve(first.terms, first.reserveSig) as `0x${string}`)).ok);
  assert.equal((await t.funds(1)).held, $(21));
  assert.equal((await t.desk.status(o.id, o.who.id)).payTo, undefined, "still never shown");
  await t.wait(27 * 60);
  await t.desk.tick();
  await t.desk.tick();
  assert.equal((await t.funds(1)).held, 0n);
  assert.equal((await t.store.order(o.id))!.stage, "closed");
});

test("nobody pays: the partner has their dollars back, and three in a day is the most a customer can waste", async () => {
  const t = await town();
  await t.addPartner(1);
  const who = t.buyer();
  for (let i = 0; i < 3; i++) {
    const o = await t.start({ buyer: who });
    await t.wait(27 * 60);
    await t.desk.tick();
    await t.desk.tick();
    assert.equal((await t.store.order(o.id))!.stage, "closed");
  }
  assert.equal((await t.funds(1)).free, $(2000));
  await assert.rejects(t.start({ buyer: who }), refused("WAIT"));
});

test("PEN: a customer who says they paid, with no money, gets nothing", async () => {
  const t = await town();
  await t.addPartner(1);
  const o = await t.start();
  await t.desk.iPaid(o.id, o.who.id);
  assert.equal(await t.bal(SHOP), 0n);
  await t.wait(32 * 60);
  await t.desk.tick();
  assert.equal(t.alerts[0]!.what, "dispute");
  assert.ok((await t.resolve(o.id, false)).ok);
  assert.equal((await t.desk.status(o.id, o.who.id)).stage, "closed");
  assert.equal((await t.funds(1)).free, $(2000));
  assert.equal((await t.store.partner("p1"))!.lost, 0);
});

test("PEN: a partner who takes the transfer and denies it loses the order, the penalty and their place", async () => {
  const t = await town();
  await t.addPartner(1);
  t.moods.set("p1", "denies");
  const o = await t.start();
  await t.desk.iPaid(o.id, o.who.id);
  await t.wait(32 * 60);
  await t.desk.tick();
  assert.equal((await t.store.order(o.id))!.stage, "dispute");
  assert.ok((await t.resolve(o.id, true)).ok);
  assert.equal((await t.desk.status(o.id, o.who.id)).stage, "paid");
  assert.equal(await t.bal(SHOP), $(20.8));
  const p = (await t.store.partner("p1"))!;
  assert.deepEqual([p.status, p.lost, p.missed], ["paused", 1, 1]);
  await assert.rejects(t.start(), refused("NOBODY"));
});

test("PEN: money from someone else's account pays nobody, and a partner can't use 'wrong name' to keep it", async () => {
  const t = await town();
  await t.addPartner(1);
  const o = await t.start();
  assert.equal(await t.desk.arrived("p1", t.notice(o, { sender: "FATIMA BELLO", source: "partner" })), "send back");
  assert.equal(t.alerts[0]!.what, "sendback");
  await t.wait(2 * 3600);
  await t.desk.tick();
  await t.desk.tick();
  assert.equal(await t.bal(SHOP), 0n);
  assert.equal((await t.funds(1)).held, $(21), "still held until someone sees it was sent back");
  assert.ok((await t.resolve(o.id, false)).ok);
  assert.equal((await t.desk.status(o.id, o.who.id)).stage, "closed");
});

test("PEN: one bank message pays one order, once; too little, another currency and unclear names go to a person", async () => {
  const t = await town();
  await t.addPartner(1);
  const a = await t.start();
  const n = t.notice(a);
  assert.equal(await t.desk.arrived("p1", n), "paid");
  await t.desk.tick();
  const b = await t.start();
  assert.equal(await t.desk.arrived("p1", { ...n, text: `TRF/${b.payTo!.code}` }), "used");
  assert.equal(await t.desk.arrived("p1", t.notice(b, { amount: b.localAmount - 1n })), "person");
  await t.addPartner(2, { rate: 145_500 });
  const c = await t.start();
  assert.equal(await t.desk.arrived("p2", t.notice(c, { currency: "KES" })), "person");
  await t.addPartner(3, { rate: 145_000 });
  const d = await t.start();
  assert.equal(await t.desk.arrived("p3", t.notice(d, { sender: "C OKORO" })), "person");
  assert.equal(await t.desk.arrived("p3", t.notice(d, { text: "nothing here", amount: 5n })), "unknown");
  assert.equal(await t.bal(SHOP), $(19.8), "only the first was paid");
  await t.desk.tick();
  assert.equal((await t.funds(1)).held + (await t.funds(2)).held + (await t.funds(3)).held, $(63), "the rest wait for a person");
});

test("PEN: a partner's forged signature, silence or missing dollars just moves the customer on to the next one", async () => {
  const t = await town();
  await t.addPartner(1, { rate: 145_000 });
  await t.addPartner(2, { rate: 145_100 });
  await t.addPartner(3, { rate: 145_200 }, 0);
  await t.addPartner(4, { rate: 146_000 });
  t.moods.set("p1", "forges");
  t.moods.set("p2", "asleep");
  const o = await t.start();
  assert.equal(o.payTo!.holder, "Partner 4");
  assert.ok(!t.asked.includes("reserve:p3"), "nobody is asked for dollars they don't have");
});

test("the customer never pays more than the price they agreed to", async () => {
  const t = await town();
  await t.addPartner(1, { rate: 145_000 });
  const q = (await t.desk.quote("NG", $(20)))!;
  await t.store.changePartner("p1", (p) => ({ ...p, rate: 147_000 }));
  await assert.rejects(t.start({ agreed: q.localAmount }), refused("BUSY"));
});

test("PEN: rates far from the market, in either direction, are never offered; with no market price nobody is", async () => {
  const t = await town();
  await t.addPartner(1, { rate: 149_351 });
  await t.addPartner(2, { rate: 140_649 });
  assert.equal(await t.desk.quote("NG", $(20)), null);
  await t.addPartner(3, { rate: 149_350 });
  assert.ok(await t.desk.quote("NG", $(20)));
  t.net.market = null;
  assert.equal(await t.desk.quote("NG", $(20)), null);
});

test("who is offered: the cheapest with a good record, never someone away, untested for the size, or the shop itself", async () => {
  const t = await town();
  const p1 = await t.addPartner(1, { rate: 145_000, missed: 40, seconds: 600 });
  await t.addPartner(2, { rate: 146_000 });
  assert.equal((await t.start()).payTo!.holder, "Partner 2", "a slightly better price doesn't make up for a bad record");
  await assert.rejects(t.start({ merchant: p1.wallet, units: $(20), buyer: { ...t.buyer(), wallets: [(await t.store.partner("p2"))!.wallet] } }), refused("NOBODY"));
  assert.deepEqual([trustCents({ done: 0, lost: 0 }), trustCents({ done: 20, lost: 0 }), trustCents({ done: 500, lost: 1 })], [5_000, 25_000, 5_000]);
  await t.store.changePartner("p1", (p) => ({ ...p, status: "removed" }));
  await t.store.changePartner("p2", (p) => ({ ...p, done: 3 }));
  await assert.rejects(t.start({ units: $(51) }), refused("NOBODY"));
  t.c.setTime(t.c.time() + 61);
  await assert.rejects(t.start(), refused("NOBODY"));
});

test("two customers paying one partner the same sum are never confused", async () => {
  const t = await town();
  await t.addPartner(1);
  const a = await t.start();
  await assert.rejects(t.start(), refused("NOBODY"), "the same sum waits, or goes to someone else");
  const b = await t.start({ units: $(21) });
  // The bank dropped the code: the sum still says whose it is.
  assert.equal(await t.desk.arrived("p1", t.notice(b, { text: "TRANSFER" })), "paid");
  assert.equal((await t.desk.status(b.id, b.who.id)).stage, "paid");
  assert.equal((await t.desk.status(a.id, a.who.id)).stage, "waiting");
});

test("a country is closed until it's opened, and asks for identity where the law does", async () => {
  const shut = await town({ country: { open: false } });
  await shut.addPartner(1);
  await assert.rejects(shut.start(), refused("CLOSED"));
  await assert.rejects(shut.desk.quote("KE", $(20)), refused("CLOSED"));
  const t = await town();
  await t.addPartner(1);
  await assert.rejects(t.start({ buyer: { ...t.buyer(), idChecked: false } }), refused("ID_NEEDED"));
  await assert.rejects(t.start({ buyer: t.buyer("Ada") }), refused("INVALID"));
  const o = await t.start();
  await assert.rejects(t.desk.status(o.id, "someone else"), refused("NOT_FOUND"));
  await assert.rejects(t.desk.iPaid(o.id, "someone else"), refused("NOT_FOUND"));
});

test("the partner's app is away when the money lands: paid as soon as it's back", async () => {
  const t = await town();
  await t.addPartner(1);
  const o = await t.start();
  t.moods.set("p1", "asleep");
  assert.equal(await t.desk.arrived("p1", t.notice(o)), "paid");
  assert.equal(await t.bal(SHOP), 0n);
  t.moods.set("p1", "honest");
  await t.desk.tick();
  assert.equal((await t.desk.status(o.id, o.who.id)).stage, "paid");
  assert.equal(await t.bal(SHOP), $(19.8));
});

test("names: the same person however a bank writes it, and never a stranger or a guess", () => {
  for (const [a, b] of [["Chibuisi Michael", "MICHAEL CHIBUISI"], ["Chibuisi Michael Okoro", "OKORO, CHIBUISI M."], ["Zoë Adébáyọ̀", "Adebayo Zoe"], ["Mrs. Ada Obi", "ADA OBI"], ["Kemi O'Brien", "OBRIEN KEMI"], ["Ada Ngozi Obi", "Ada Obi"]]) assert.equal(sameName(a!, b!), "yes", `${a} / ${b}`);
  for (const [a, b] of [["Chibuisi Michael", "Chibuisi Okoro"], ["Ada Obi", "A O"], ["Ada Obi", "ADA"], ["Ada Obi", "Ada Obinna"]]) assert.notEqual(sameName(a!, b!), "yes", `${a} / ${b}`);
  for (const [a, b] of [["Ada Obi", "Fatima Bello"], ["Ada Obi", ""], ["", ""]]) assert.equal(sameName(a!, b!), "no", `${a} / ${b}`);
});

test("kept in Postgres, sealed: the same rules hold, and two servers can't open two payments or use a message twice", async () => {
  const pg = new PGlite();
  const wrap = (q: Pick<PGlite, "query">): SqlClient => ({ query: (text, params) => q.query(text, params ?? []) as never, transaction: (fn) => pg.transaction((tx) => fn(wrap(tx as unknown as PGlite))) });
  const store = new SqlLocalStore(wrap(pg), new AesGcmSealer([["k1", Buffer.alloc(32, 5)]]));
  await store.migrate();
  await store.migrate();
  const t = await town({ store });
  await t.addPartner(1);
  await t.addPartner(2);
  const who = t.buyer();
  const both = await Promise.allSettled([t.start({ buyer: who }), t.start({ buyer: who })]);
  assert.deepEqual(both.map((x) => x.status).sort(), ["fulfilled", "rejected"]);
  const o = (both.find((x) => x.status === "fulfilled") as PromiseFulfilledResult<Awaited<ReturnType<typeof t.start>>>).value;
  const id = (await store.order(o.id))!.partnerId;
  const n = t.notice(o);
  assert.deepEqual((await Promise.all([t.desk.arrived(id, n), t.desk.arrived(id, n)])).filter((x) => x === "paid").length, 1);
  assert.equal((await t.desk.status(o.id, who.id)).stage, "paid");
  assert.equal(await t.bal(SHOP), $(19.8));
  const raw = JSON.stringify((await pg.query("select * from recievr_local_orders")).rows) + JSON.stringify((await pg.query("select * from recievr_local_partners")).rows);
  for (const x of ["Chibuisi", "Test Bank", "0000000001", who.id]) assert.ok(!raw.includes(x), `${x} is readable`);
});
