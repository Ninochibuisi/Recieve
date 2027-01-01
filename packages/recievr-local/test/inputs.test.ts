/** What local payments take from outside: rates and who someone is. Each test is a source being wrong, late or absent. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { LocalError, MarketRates, MemoryLocalStore, People, SqlLocalStore, type IdAnswer, type LocalStore, type RateSource } from "../src/index.js";
import { town } from "./town.js";

const NOW = new Date("2027-01-01T12:00:00Z");
const src = (name: string, per: number | null, ageMin = 1): RateSource => ({ name, read: async () => (per === null ? null : { per, at: new Date(NOW.getTime() - ageMin * 60_000) }) });
const rate = (...s: RateSource[]) => new MarketRates(s, () => NOW).market("BRL");

test("a rate needs two fresh sources that agree within 1%", async () => {
  assert.equal(await rate(src("a", 5.45), src("b", 5.45)), 5_450_000);
  assert.equal(await rate(src("a", 5.45), src("b", 5.49)), 5_470_000);
  assert.equal(await rate(src("a", 5.45), src("b", 5.7)), null, "two that differ: nobody knows which is right");
  assert.equal(await rate(src("a", 5.45), src("b", 5.45, 61)), null, "an hour old is too old");
  assert.equal(await rate(src("a", 5.45), src("b", 5.45, -5)), null, "a time in the future is a broken source");
  assert.equal(await rate(src("a", 5.45), src("b", null)), null);
  assert.equal(await rate(src("a", 5.45), { name: "b", read: async () => Promise.reject(new Error("down")) }), null);
  assert.equal(await rate(src("a", 5.45), src("b", 545), src("c", 5.46)), 5_460_000, "one wild source is outvoted");
  for (const bad of [0, -1, NaN, Infinity]) assert.equal(await rate(src("a", 5.45), src("b", bad)), null);
  assert.throws(() => new MarketRates([src("a", 1), src("a", 1)]), /two different/);
  assert.equal(await new MarketRates([src("a", 157), src("b", 157)], () => NOW).market("JPY"), 1_570_000, "yen have no cents");
});

const stores: [string, () => Promise<LocalStore>][] = [
  ["memory", async () => new MemoryLocalStore()],
  ["database", async () => {
    const db = new PGlite();
    const client = { query: async (q: string, p?: unknown[]) => ({ rows: (await db.query(q, p as never[])).rows }) } as never as ConstructorParameters<typeof SqlLocalStore>[0];
    (client as { transaction: unknown }).transaction = (f: (c: unknown) => unknown) => f(client);
    const s = new SqlLocalStore(client);
    await s.migrate();
    return s;
  }],
];

for (const [kind, make] of stores)
  test(`who is paying comes from the identity service, and only when we ask it (${kind})`, async () => {
    let answer: IdAnswer | "down" = { state: "waiting" };
    let now = NOW;
    const asked: string[] = [];
    const people = new People({ store: await make(), now: () => now, service: { start: async (ref) => ({ url: `https://id.example/${ref}` }), read: async (ref) => { asked.push(ref); if (answer === "down") throw new Error("down"); return answer; } } });
    assert.equal(await people.state("co_1"), "needed");
    assert.equal(await people.find("co_1"), null);
    const { url } = await people.start("co_1", "https://pay.example");
    assert.equal(await people.state("co_1"), "waiting");
    answer = "down";
    assert.equal(await people.state("co_1"), "waiting", "a service that's down has not said yes");
    answer = { state: "yes", person: "p9", name: "  Maria   da Silva ", clear: true };
    assert.deepEqual(await people.find("co_1"), { id: "p9", name: "Maria da Silva" });
    assert.ok(url.endsWith(asked[0] as string));
    const calls = asked.length;
    answer = { state: "no" };
    assert.deepEqual(await people.find("co_1"), { id: "p9", name: "Maria da Silva" }, "the answer stands");
    assert.equal(asked.length, calls);
    await assert.rejects(people.start("co_1", "https://pay.example"), /already/);
    assert.equal(await people.find("co_2"), null, "another checkout is another person");
    now = new Date(NOW.getTime() + 25 * 3_600_000);
    assert.equal(await people.find("co_1"), null, "and it lasts a day");
  });

test("someone on a sanctions list, or not clearly checked, is a no; three tries and that's all", async () => {
  const store = new MemoryLocalStore();
  let answer = { state: "yes", person: "p1", name: "Maria Silva", clear: false } as IdAnswer;
  const people = new People({ store, now: () => NOW, service: { start: async () => ({ url: "https://id.example" }), read: async () => answer } });
  for (const a of [answer, { state: "yes", person: "", name: "Maria Silva", clear: true }, { state: "yes", person: "p1", name: " ", clear: true }] as IdAnswer[]) {
    answer = a;
    await people.start("co_1", "x");
    assert.equal(await people.state("co_1"), "no");
    assert.equal(await people.find("co_1"), null);
  }
  await assert.rejects(people.start("co_1", "x"), (e: LocalError) => e.code === "WAIT");
});

test("sanctions: a listed wallet is never matched, and one listed halfway leaves the dollars held for a person", async () => {
  const t = await town();
  const p = await t.addPartner(1);
  t.net.blocked.add(p.wallet.toLowerCase());
  await assert.rejects(t.start(), (e: LocalError) => e.code === "NOBODY");
  t.net.blocked.clear();
  const o = await t.start();
  t.net.blocked.add(p.wallet.toLowerCase());
  await t.desk.arrived("p1", t.notice(o));
  const after = await t.store.order(o.id);
  assert.equal(after?.stage, "dispute");
  assert.match(after?.why ?? "", /sanctions/);
  assert.equal(t.sent.some((s) => s.id.startsWith("confirm:")), false);
  assert.equal(t.alerts.length, 1);
  await t.desk.tick();
  assert.equal(t.alerts.length, 1, "said once");
});

test("a partner who hasn't accepted that banks can take money back gets no orders", async () => {
  const t = await town();
  const p = await t.addPartner(1);
  const { agreedAt: _a, ...rest } = p;
  await t.store.putPartner(rest);
  await assert.rejects(t.start(), (e: LocalError) => e.code === "NOBODY");
});

test("names are taken out of finished payments after their time; open ones keep them", async () => {
  for (const [, make] of stores) {
    const t = await town({ store: await make() });
    await t.addPartner(1);
    const done = await t.start();
    await t.desk.arrived("p1", t.notice(done));
    await t.desk.tick();
    assert.equal((await t.store.order(done.id))?.stage, "paid");
    const open = await t.start();
    await t.store.forget(new Date(t.now().getTime() + 1000));
    const was = await t.store.order(done.id);
    assert.deepEqual([was?.buyer.name, was?.notice, was?.localAmount], ["", undefined, done.localAmount]);
    assert.notEqual((await t.store.order(open.id))?.buyer.name, "");
  }
});
