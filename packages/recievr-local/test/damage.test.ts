/**
 * Worst days: servers that die mid-step, a database put back from yesterday, a server taken over. Each test measures
 * what can be lost, not only that something was refused.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { localOrderKey, localReceivedDigest } from "@recievr/chain";
import { Arrived, checkAsk, MemoryLocalStore, termsHash, type Ask, type LocalStore } from "../src/index.js";
import { $, SHOP, town } from "./town.js";

/** A store that dies before or after doing what it was asked, when told to. */
function shaky(inner: LocalStore, roll: () => "fine" | "before" | "after"): LocalStore {
  return new Proxy(inner, {
    get(t, k) {
      const f = Reflect.get(t, k) as unknown;
      if (typeof f !== "function") return f;
      return async (...a: unknown[]) => {
        const r = roll();
        if (r === "before") throw new Error("the server died");
        const out = await (f as (...x: unknown[]) => Promise<unknown>).apply(t, a);
        if (r === "after") throw new Error("the server died");
        return out;
      };
    },
  });
}

test("DAMAGE: dying at every possible moment while money arrives never loses it", async () => {
  // One run for each store call the step makes, dying just before and just after it.
  for (const when of ["before", "after"] as const) {
    for (let at = 0; at < 14; at++) {
      let n = -1;
      const store = shaky(new MemoryLocalStore(), () => (n >= 0 && n++ === at ? when : "fine"));
      const t = await town({ store });
      await t.addPartner(1);
      const o = await t.start();
      const note = t.notice(o);
      n = 0;
      await t.desk.arrived("p1", note).catch(() => undefined);
      n = -1;
      // The partner's app, or the bank, sends the same message again; then the clock runs far past every limit.
      await t.desk.arrived("p1", note).catch(() => undefined);
      await t.desk.tick();
      await t.wait(90 * 60);
      for (let i = 0; i < 3; i++) await t.desk.tick();
      assert.equal(await t.bal(SHOP), $(19.8), `died ${when} call ${at}: the customer paid and the shop wasn't`);
      assert.equal((await store.order(o.id))!.stage, "paid");
    }
  }
});

test("DAMAGE: a month of random failures: every dollar accounted for, nobody paid twice, no paying customer forgotten", async () => {
  let seed = 20270102;
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 8) % n;
  let trouble = false;
  const store = shaky(new MemoryLocalStore(), () => (trouble && rnd(25) === 0 ? (rnd(2) ? "before" : "after") : "fine"));
  const t = await town({ store });
  for (const i of [1, 2, 3]) await t.addPartner(i, {}, 20_000);
  const began = (await Promise.all([1, 2, 3].map((i) => t.funds(i)))).reduce((a, f) => a + f.free + f.held, 0n);
  const sentMoney = new Map<string, { partner: string; note: ReturnType<typeof t.notice> }>();
  const quiet = async <T>(f: () => Promise<T>) => f().catch(() => null);
  for (let i = 0; i < 260; i++) {
    trouble = true;
    t.net.down = rnd(6) === 0;
    for (const p of ["p1", "p2", "p3"]) t.moods.set(p, rnd(8) ? "honest" : "asleep");
    const o = await quiet(() => t.start({ units: BigInt(5_000_000 + rnd(40_000_000)) }));
    if (o && o.payTo && rnd(4)) {
      const partner = (await new Promise<string>((ok) => ((trouble = false), void store.order(o.id).then((x) => ok(x!.partnerId)))));
      trouble = true;
      const note = t.notice(o);
      sentMoney.set(o.id, { partner, note });
      if (rnd(2)) await quiet(() => t.desk.iPaid(o.id, o.who.id));
      await quiet(() => t.desk.arrived(partner, note));
    }
    // Banks' messages are sent again until we say we have them.
    for (const { partner, note } of [...sentMoney.values()].slice(-6)) await quiet(() => t.desk.arrived(partner, note));
    await quiet(() => t.desk.tick());
    await quiet(() => t.wait(60 + rnd(600)));
  }
  trouble = false;
  t.net.down = false;
  for (const p of ["p1", "p2", "p3"]) t.moods.set(p, "honest");
  for (let i = 0; i < 6; i++) {
    for (const { partner, note } of sentMoney.values()) await t.desk.arrived(partner, note);
    await t.desk.tick();
    await t.wait(20 * 60);
  }
  const paid = t.logs.length ? await t.bal(SHOP) : 0n;
  const left = (await Promise.all([1, 2, 3].map((i) => t.funds(i)))).reduce((a, f) => a + f.free + f.held, 0n);
  let gross = 0n;
  for (const id of sentMoney.keys()) {
    const o = (await store.order(id))!;
    assert.ok(o.stage === "paid" || o.stage === "dispute", `${id} paid real money and ended ${o.stage}: ${o.history.map((h) => h.what).join(", ")}`);
    if (o.stage === "paid") gross += o.terms.amount;
  }
  assert.ok(sentMoney.size > 60, `${sentMoney.size} customers paid`);
  assert.equal(began - left, gross, "partners are down exactly what customers bought");
  assert.ok(gross - paid <= gross / 100n + 200n && gross - paid > 0n, "and the shop has it, less 1%");
  assert.equal((await store.openOrders(1_000)).filter((o) => o.stage !== "dispute").length, 0, "nothing left hanging");
});

test("DAMAGE: the database is put back from before an order: nobody is paid twice and the partner's dollars aren't stuck", async () => {
  const store = new MemoryLocalStore();
  const t = await town({ store });
  await t.addPartner(1);
  const old = await t.start({ buyer: t.buyer("Maria da Silva") });
  const copy = new MemoryLocalStore();
  for (const p of await store.allPartners()) await copy.putPartner(p);
  await copy.addOrder((await store.order(old.id))!);
  await t.desk.arrived("p1", t.notice(old, { sender: "MARIA DA SILVA" }));
  const lost = await t.start({ units: $(30) });
  const before = await t.bal(SHOP);
  // Yesterday's copy takes over: it thinks the first order is still waiting and has never heard of the second.
  const again = await town({ store: copy });
  void again;
  const ports = (t.desk as unknown as { ports: { store: LocalStore } }).ports;
  ports.store = copy;
  await t.desk.arrived("p1", t.notice(old, { sender: "MARIA DA SILVA" })).catch(() => undefined);
  await t.desk.tick();
  assert.equal((await copy.order(old.id))!.stage, "paid", "the contract's word wins over our record");
  assert.equal(await t.bal(SHOP), before, "not paid a second time");
  await t.wait(60 * 60);
  const { encodeLocalRelease } = await import("@recievr/chain");
  const r = await t.c.raw("0x0000000000000000000000000000000000000a01", t.contract, encodeLocalRelease((await store.order(lost.id))!.key) as `0x${string}`);
  assert.ok(r.ok, "the partner frees them without us");
  assert.equal((await t.funds(1)).held, 0n);
});

test("DAMAGE: our server is taken over: one 'it arrived' releases that order, never a bigger one hiding behind its number", async () => {
  const t = await town();
  const home = { chain: "ethereum" as const, address: t.contract };
  const account = { method: "pix", bank: "Banco Um", number: "1", holder: "Lucia Prado" };
  const ask = (kind: Ask["kind"], over: { orderId?: string; merchant?: string; units?: bigint; localAmount?: bigint; ref?: number }): Ask => {
    const a = { orderId: over.orderId ?? "lo_1", currency: "BRL", localAmount: over.localAmount ?? 10_980n, code: "K10001", account };
    const terms = { ref: `0x${String(over.ref ?? 1).padStart(64, "0")}`, partner: "0x0000000000000000000000000000000000000a01", merchant: over.merchant ?? SHOP, amount: over.units ?? $(20), payBy: t.c.time() + 900, terms: termsHash(a) };
    const key = localOrderKey(home, terms);
    return { kind, contract: home, terms, digest: kind === "reserve" ? key : localReceivedDigest(home, key), ...a };
  };
  const thief = "0x000000000000000000000000000000000000dEaD";
  const mine = new Arrived();
  const real = { units: $(20) };
  const big = { units: $(500), localAmount: 274_500n, merchant: thief, ref: 2 };
  // Every one of these passes the older checks by itself. That was the hole.
  for (const x of [ask("reserve", real), ask("reserve", big), ask("received", real), ask("received", big)]) assert.ok(checkAsk(x, home, x.kind));

  assert.equal(mine.reserve(ask("reserve", real)), true);
  assert.equal(mine.reserve(ask("reserve", real)), true, "the same question again is fine");
  assert.equal(mine.reserve(ask("reserve", big)), false, "a second order under the same number");
  assert.equal(mine.confirms(ask("received", real)), false, "not before the partner says so");
  mine.say("lo_1", "BRL", 10_980n);
  assert.equal(mine.confirms(ask("received", big)), false);
  assert.equal(mine.confirms(ask("received", { ...real, merchant: thief })), false, "the same sum to someone else");
  assert.equal(mine.confirms(ask("received", real)), true);

  // The app was closed in between, so it no longer knows what it reserved: still one order, for no more than arrived.
  const later = new Arrived();
  later.say("lo_1", "BRL", 10_980n);
  assert.equal(later.confirms(ask("received", big)), false);
  assert.equal(later.confirms(ask("received", real)), true);
  assert.equal(later.confirms(ask("received", { ...real, merchant: thief, ref: 3 })), false, "one 'it arrived', one signature");
  later.say("lo_2", "BRL", 10_980n);
  assert.equal(later.confirms({ ...ask("received", { orderId: "lo_2" }), currency: "USD" }), false);
});

test("what a partner types can't outrank their bank: a wrong name or amount typed first is put right", async () => {
  for (const lie of [{ amount: 1n }, { sender: "Somebody Else" }]) {
    const t = await town();
    await t.addPartner(1);
    const o = await t.start();
    await t.desk.arrived("p1", t.notice(o, { ...lie, source: "partner" }));
    assert.match((await t.store.order(o.id))?.stage ?? "", /dispute|sendback/);
    assert.equal(await t.desk.arrived("p1", t.notice(o)), "paid");
    await t.desk.tick();
    assert.equal((await t.store.order(o.id))?.stage, "paid");
    // And never the other way round.
    const q = await t.start();
    await t.desk.arrived("p1", t.notice(q, { amount: 1n }));
    assert.equal(await t.desk.arrived("p1", t.notice(q, { source: "partner" })), "unknown");
  }
});
