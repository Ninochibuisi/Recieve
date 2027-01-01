/** Local payments from both sides, against the real contract. Tests named PEN are someone trying to cheat. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { AesGcmSealer, type SqlClient } from "@recievr/engine";
import { COUNTRIES, LocalError, localAmount, sameName, SqlLocalStore, trustCents } from "../src/index.js";
import { $, SHOP, town } from "./town.js";

const refused = (code: LocalError["code"]) => (e: unknown) => e instanceof LocalError && e.code === code;

test("a customer pays in reais and the shop is paid in dollars, with nobody touching anything in between", async () => {
  const t = await town();
  await t.addPartner(1);
  const q = await t.desk.quote("BR", $(20));
  assert.equal(q!.localAmount, 10_980n, "20 dollars at 5.49 reais, in centavos");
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
  await t.addPartner(2, { rate: 5_530_000 });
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
  await t.addPartner(2, { rate: 5_470_000 });
  const c = await t.start();
  assert.equal(await t.desk.arrived("p2", t.notice(c, { currency: "KES" })), "person");
  await t.addPartner(3, { rate: 5_450_000 });
  const d = await t.start();
  assert.equal(await t.desk.arrived("p3", t.notice(d, { sender: "C OKORO" })), "person");
  assert.equal(await t.desk.arrived("p3", t.notice(d, { text: "nothing here", amount: 5n })), "unknown");
  assert.equal(await t.bal(SHOP), $(19.8), "only the first was paid");
  await t.desk.tick();
  assert.equal((await t.funds(1)).held + (await t.funds(2)).held + (await t.funds(3)).held, $(63), "the rest wait for a person");
});

test("PEN: a partner's forged signature, silence or missing dollars just moves the customer on to the next one", async () => {
  const t = await town();
  await t.addPartner(1, { rate: 5_450_000 });
  await t.addPartner(2, { rate: 5_454_000 });
  await t.addPartner(3, { rate: 5_458_000 }, 0);
  await t.addPartner(4, { rate: 5_490_000 });
  t.moods.set("p1", "forges");
  t.moods.set("p2", "asleep");
  const o = await t.start();
  assert.equal(o.payTo!.holder, "Partner 4");
  assert.ok(!t.asked.includes("reserve:p3"), "nobody is asked for dollars they don't have");
});

test("the customer never pays more than the price they agreed to", async () => {
  const t = await town();
  await t.addPartner(1, { rate: 5_450_000 });
  const q = (await t.desk.quote("BR", $(20)))!;
  await t.store.changePartner("p1", (p) => ({ ...p, rate: 5_530_000 }));
  await assert.rejects(t.start({ agreed: q.localAmount }), refused("BUSY"));
});

test("PEN: rates far from the market, in either direction, are never offered; with no market price nobody is", async () => {
  const t = await town();
  await t.addPartner(1, { rate: 5_613_501 });
  await t.addPartner(2, { rate: 5_286_499 });
  assert.equal(await t.desk.quote("BR", $(20)), null);
  await t.addPartner(3, { rate: 5_613_500 });
  assert.ok(await t.desk.quote("BR", $(20)));
  t.net.market = null;
  assert.equal(await t.desk.quote("BR", $(20)), null);
});

test("who is offered: the cheapest with a good record, never someone away, untested for the size, or the shop itself", async () => {
  const t = await town();
  const p1 = await t.addPartner(1, { rate: 5_450_000, missed: 40, seconds: 600 });
  await t.addPartner(2, { rate: 5_490_000 });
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

test("the same payment works in every kind of place: currency, transfer, script and way of naming", async () => {
  for (const x of [
    { in: "DE", rate: 912_345, units: $(20), due: 1825n, name: "Jürgen Müller", bank: "MUELLER JUERGEN" },
    { in: "GB", rate: 784_321, units: $(20), due: 1569n, name: "Siobhán O'Neill", bank: "ONEILL S SIOBHAN" },
    { in: "IN", rate: 85_123_400, units: $(20), due: 170_247n, name: "राजेश कुमार", bank: "कुमार राजेश" },
    { in: "ID", rate: 16_250_000_000, units: $(20), due: 32_500_000n, name: "Suharto", bank: "SUHARTO" },
    { in: "KE", rate: 129_150_000, units: $(20), due: 258_300n, name: "Wanjiru Kamau", bank: "KAMAU WANJIRU N" },
    { in: "MX", rate: 18_432_100, units: $(20), due: 36_865n, name: "María de la Cruz Peña", bank: "MARIA CRUZ PENA" },
  ]) {
    const t = await town({ in: x.in, market: x.rate });
    await t.addPartner(1, { rate: x.rate });
    const o = await t.start({ units: x.units, buyer: t.buyer(x.name) });
    assert.equal(o.localAmount, x.due, x.in);
    assert.ok(COUNTRIES[x.in]!.methods.includes(o.payTo!.method));
    assert.equal(await t.desk.arrived("p1", t.notice(o, { sender: x.bank })), "paid", x.in);
    assert.equal((await t.desk.status(o.id, o.who.id)).stage, "paid", x.in);
    assert.equal(await t.bal(SHOP), $(19.8), x.in);
  }
});

test("every country starts closed, and lists nothing a sender can simply reverse", () => {
  assert.ok(Object.keys(COUNTRIES).length > 15);
  for (const c of Object.values(COUNTRIES)) {
    assert.equal(c.open, false, c.code);
    assert.ok(c.methods.length > 0 && !c.methods.some((m) => /card|paypal|debit|venmo|cheque|check|mpesa/.test(m)), c.code);
  }
});

test("PEN: a partner offering an account that can be reversed is never used", async () => {
  const t = await town();
  await t.addPartner(1, { accounts: [{ method: "paypal", bank: "PayPal", number: "x@y.example", holder: "Partner 1" }] });
  await assert.rejects(t.start(), refused("NOBODY"));
});

test("a price is exact to the smallest coin, even where a dollar is worth less than one euro or a pound", () => {
  assert.equal(localAmount($(100), 6, 912_345), 9124n, "91.2345 cents a dollar: rounding the rate first would ask 91.00 or 92.00");
  assert.equal(localAmount($(100), 6, 1_553_700), 15_537n, "155.37 yen a dollar, and no smaller coin than a yen");
});

test("names: the same person however a bank writes it, and never a stranger or a guess", () => {
  for (const [a, b] of [["Chibuisi Michael Okoro", "OKORO, CHIBUISI M."], ["Zoë Adébáyọ̀", "Adebayo Zoe"], ["Mrs. Ada Obi", "ADA OBI"], ["Kemi O'Brien", "OBRIEN KEMI"], ["João da Silva", "JOAO SILVA"], ["Ahmad bin Ali", "ALI AHMAD"], ["Łukasz Wójcik", "WOJCIK LUKASZ"], ["Søren Kjær", "KJAER SOREN"], ["Işıl Yılmaz", "ISIL YILMAZ"], ["王小明", "王 小明"], ["김민준", "김민준"], ["Анна Королёва", "КОРОЛЕВА АННА"], ["สมชาย ใจดี", "ใจดี สมชาย"]]) assert.equal(sameName(a!, b!), "yes", `${a} / ${b}`);
  for (const [a, b] of [["Ada Obi", "Fatima Bello"], ["Ada Obi", ""], ["", ""], ["王小明", "王小红"], ["राम सिंह", "रमा सेठ"]]) assert.equal(sameName(a!, b!), "no", `${a} / ${b}`);
  for (const [a, b] of [["Chibuisi Michael", "Chibuisi Okoro"], ["Ada Obi", "A O"], ["Ada Obi", "ADA"], ["Ada Obi", "Ada Obinna"], ["कमल सिंह", "कमला सिंह"], ["Suharto", "Suharto Wijaya"]]) assert.notEqual(sameName(a!, b!), "yes", `${a} / ${b}`);
  for (const [a, b] of [["王小明", "WANG XIAOMING"], ["Анна Королёва", "ANNA KOROLEVA"], ["محمد علي", "MOHAMED ALI"]]) assert.equal(sameName(a!, b!), "unsure", `${a} / ${b}: another alphabet is for a person to judge`);
  assert.equal(sameName("Suharto", "SUHARTO"), "unsure");
  assert.equal(sameName("Suharto", "SUHARTO", { oneName: true }), "yes");
  assert.notEqual(sameName("Suharto", "SUKARNO", { oneName: true }), "yes");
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

test("a person settles it: an unclear name goes back to the partner with no penalty and time to answer", async () => {
  const t = await town();
  await t.addPartner(1);
  const o = await t.start();
  assert.equal(await t.desk.arrived("p1", t.notice(o, { sender: "C OKORO" })), "person");
  await t.wait(40 * 60);
  await t.desk.tick();
  const [d] = await t.desk.disputes();
  assert.deepEqual([d!.held, d!.canConfirm, d!.checks!.amount, d!.checks!.name, d!.checks!.code, d!.cents], [true, true, true, "unsure", true, 2000]);
  t.moods.set("p1", "asleep");
  await t.desk.askToConfirm(o.id, "ada@example.com", "Called the bank: same person");
  await t.wait(20 * 60);
  await t.desk.tick();
  assert.equal((await t.store.order(o.id))!.stage, "checking", "not straight back to dispute");
  t.moods.set("p1", "honest");
  await t.desk.tick();
  await t.desk.tick();
  assert.equal((await t.store.order(o.id))!.stage, "paid");
  assert.equal(await t.bal(SHOP), $(19.8), "no penalty taken");
  assert.equal((await t.funds(1)).held, 0n);
  assert.equal((await t.store.partner("p1"))!.lost, 0);
});

test("a decision moves nothing by itself, waits for the partner's time, and names exactly the call the group approves", async () => {
  const t = await town();
  await t.addPartner(1);
  t.moods.set("p1", "denies");
  const o = await t.start();
  await t.desk.iPaid(o.id, o.who.id);
  await assert.rejects(t.desk.decide(o.id, "shop", "ada@example.com", "too soon to say"), refused("NOT_FOUND"));
  await t.wait(32 * 60);
  await t.desk.tick();
  assert.equal((await t.desk.disputes())[0]!.canConfirm, false, "nothing was seen arriving");
  await assert.rejects(t.desk.askToConfirm(o.id, "ada@example.com", "no evidence"), refused("INVALID"));
  await t.desk.decide(o.id, "partner", "ada@example.com", "changed my mind later");
  await t.desk.decide(o.id, "shop", "ada@example.com", "bank letter shows it arrived");
  assert.equal(await t.bal(SHOP), 0n);
  const [d] = await t.desk.disputes();
  assert.equal(d!.call!.to, t.contract);
  const { DESK, RESOLVER, STRANGER } = await import("./town.js");
  for (const who of [DESK, STRANGER]) assert.equal((await t.c.raw(who, t.contract, d!.call!.data as `0x${string}`)).ok, false, "only the group");
  const done = await t.c.raw(RESOLVER, t.contract, d!.call!.data as `0x${string}`);
  assert.ok(done.ok, done.error);
  await t.desk.tick();
  assert.equal(await t.bal(SHOP), $(20.8));
  assert.deepEqual(await t.desk.disputes(), []);
});

test("PEN: a transfer from a stranger can never be waved through as the customer's", async () => {
  const t = await town();
  await t.addPartner(1);
  const o = await t.start();
  await t.desk.arrived("p1", t.notice(o, { sender: "FATIMA BELLO" }));
  await t.wait(40 * 60);
  await t.desk.tick();
  assert.equal((await t.desk.disputes())[0]!.canConfirm, false);
  await assert.rejects(t.desk.askToConfirm(o.id, "ada@example.com", "looks fine to me"), refused("NOT_FOUND"));
});

test("money seen after the dispute opened still counts, and pays the shop with no penalty", async () => {
  const t = await town();
  await t.addPartner(1);
  const o = await t.start();
  await t.desk.iPaid(o.id, o.who.id);
  await t.wait(32 * 60);
  await t.desk.tick();
  assert.equal((await t.desk.disputes()).length, 1);
  assert.equal(await t.desk.arrived("p1", t.notice(o)), "paid");
  await t.desk.tick();
  assert.equal((await t.store.order(o.id))!.stage, "paid");
  assert.equal(await t.bal(SHOP), $(19.8));
});
