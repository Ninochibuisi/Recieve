/** Invoices paid in parts: a deposit, then the rest, and never the rest before the deposit. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { deposit, usdcArb, world } from "./helpers.js";
import { MemoryStore } from "../src/store.js";

const DAY = 86_400_000;
type W = Awaited<ReturnType<typeof world>>;
const PARTS = [{ label: "Deposit", amountCents: 3_000 }, { label: "First draft", amountCents: 4_900 }, { label: "Balance", amountCents: 5_000 }];
const make = (w: W, over = {}) => w.engine.createLink(w.reg.merchant.id, { label: "Website", reference: "INV-7", amountCents: 12_900, once: true, parts: PARTS, ...over });
const shown = async (w: W, id: string) => (await w.engine.links(w.reg.merchant.id)).find((l) => l.id === id)!;
const states = async (w: W, id: string) => (await shown(w, id)).parts!.map((p) => p.state);
const ask = (w: W, id: string, input = {}) => w.engine.askNextPart(w.reg.merchant.id, id, input);
let n = 0;
const fresh = () => ({ allocate: () => `0x${(++n).toString(16).padStart(40, "9")}` });
async function open(w: W, id: string) {
  const t = (await w.engine.openLink(id, `3.3.3.${++n}`)).checkout_url.split("#")[1] as string;
  const v = await w.engine.quote(t, { chain: "arbitrum", token: usdcArb.address, mode: "deposit" });
  return { address: v.quote!.depositAddress!, id: v.id, cents: v.amountCents, reference: v.reference };
}
async function pay(w: W, o: { address: string; cents: number }, over = {}) {
  await w.engine.ingestDeposit("arbitrum", o.address, deposit({ txHash: `0x${String(++n).padStart(64, "b")}`, token: usdcArb.address, amount: BigInt(o.cents) * 10_000n, depth: 500, seenAt: w.now(), ...over }));
  await w.engine.tick();
}

test("deposit, middle, balance: one link, each part asked for only once the one before is paid", async () => {
  const w = await world(fresh());
  const l = await make(w, { partsTo: "Pat@Client.example" });
  assert.deepEqual(await states(w, l.id), ["due", "later", "later"]);
  await assert.rejects(ask(w, l.id), /hasn't been paid/);
  for (const [i, p] of PARTS.entries()) {
    const o = await open(w, l.id);
    assert.deepEqual([o.cents, o.reference], [p.amountCents, `INV-7 part ${i + 1} of 3`]);
    await pay(w, o, { depth: 0 });
    if (i < 2) await assert.rejects(ask(w, l.id), /hasn't been paid/, "seen isn't paid");
    await pay(w, o, { txHash: `0x${String(n).padStart(64, "b")}` });
    assert.equal((await states(w, l.id))[i], "paid");
    await assert.rejects(w.engine.openLink(l.id, `4.4.4.${i}`), i < 2 ? /this part is already paid/ : /this invoice is already paid/);
    if (i === 2) break;
    const r = await ask(w, l.id);
    assert.equal(r.to, "pat@client.example");
    assert.equal(r.link.partsTo, i === 0 ? "pat@client.example" : undefined, "the address goes once nothing more is to be sent");
    await assert.rejects(ask(w, l.id), i === 0 ? /hasn't been paid/ : /every part/, "pressed twice, asked once");
  }
  await assert.rejects(ask(w, l.id), /every part has been asked for/);
  assert.deepEqual(await states(w, l.id), ["paid", "paid", "paid"]);
});

test("two people pressing at once ask for one part, not two", async () => {
  const w = await world(fresh());
  const l = await make(w);
  await pay(w, await open(w, l.id));
  const r = await Promise.allSettled([ask(w, l.id), ask(w, l.id), ask(w, l.id)]);
  assert.equal(r.filter((x) => x.status === "fulfilled").length, 1);
  assert.deepEqual(await states(w, l.id), ["paid", "due", "later"]);
});

test("a deposit paid late, to a checkout that had run out, still counts and can't be paid twice", async () => {
  const w = await world(fresh());
  const l = await make(w);
  const first = await open(w, l.id);
  w.advance(DAY);
  await w.engine.tick();
  await open(w, l.id);
  await pay(w, first);
  assert.deepEqual(await states(w, l.id), ["paid", "later", "later"]);
  await assert.rejects(w.engine.openLink(l.id, "5.5.5.5"), /already paid/);
  await ask(w, l.id);
});

test("reminders follow the part that's due, and a customer who stopped them stays unbothered", async () => {
  const w = await world({ ...fresh(), aged: true });
  const due = (d: number) => new Date(w.now().getTime() + d * DAY);
  const l = await make(w, { partsTo: "pat@client.example", bill: { to: "pat@client.example", dueAt: due(5) } });
  w.advance(5 * DAY);
  const [r] = await w.engine.dueReminders();
  assert.deepEqual([r!.amountCents, r!.reference], [3_000, "INV-7 part 1 of 3"]);
  await pay(w, await open(w, l.id));
  assert.deepEqual(await w.engine.dueReminders(), []);
  await ask(w, l.id, { dueAt: due(5) });
  assert.deepEqual(await w.engine.dueReminders(), []);
  w.advance(5 * DAY);
  const [r2] = await w.engine.dueReminders();
  assert.deepEqual([r2!.amountCents, r2!.reference], [4_900, "INV-7 part 2 of 3"]);
  await w.engine.customerStopsReminders(l.id, "6.6.6.6");
  await pay(w, await open(w, l.id));
  await ask(w, l.id, { dueAt: due(5) });
  w.advance(6 * DAY);
  assert.deepEqual(await w.engine.dueReminders(), []);
});

test("the parts must be a sensible split of one invoice, and nothing sealed is shown", async () => {
  const w = await world(fresh());
  const bad: [object, RegExp][] = [
    [{ once: false }, /only an invoice/],
    [{ parts: PARTS.slice(0, 1) }, /2 to 6 parts/],
    [{ parts: PARTS.slice(0, 2) }, /add up/],
    [{ parts: [{ label: " ", amountCents: 6_450 }, { label: "B", amountCents: 6_450 }] }, /name/],
    [{ parts: [{ label: "A", amountCents: 50 }, { label: "B", amountCents: 12_850 }] }, /at least/],
    [{ parts: [{ label: "A", amountCents: -100 }, { label: "B", amountCents: 13_000 }] }, /at least/],
    [{ expiresAt: new Date(w.now().getTime() + DAY) }, /end date/],
    [{ partsTo: "nobody" }, /email/],
    [{ reference: "x".repeat(95) }, /reference/],
  ];
  for (const [over, why] of bad) await assert.rejects(make(w, over), why);
  const l = await make(w);
  await open(w, l.id);
  assert.doesNotMatch(JSON.stringify(await shown(w, l.id)), /tried|sess_|cs_/);
  await assert.rejects(w.engine.askNextPart("mer_someoneelse", l.id), /./);
  await w.engine.setLinkActive(w.reg.merchant.id, l.id, false);
  await assert.rejects(ask(w, l.id), /turn this invoice on/);
});

test("links opened, asked for and changed at the same moment never undo each other", async () => {
  const w = await world(fresh());
  const id = w.reg.merchant.id;
  const [a, b, c] = [await make(w), await make(w, { reference: "INV-8" }), await make(w, { reference: "INV-9" })];
  const urls = await Promise.all([a, b, c].map((l, i) => w.engine.openLink(l.id, `7.7.7.${i}`)));
  // Every link still knows the checkout it opened: opening again gives the same one back.
  for (const [i, l] of [a, b, c].entries()) assert.equal((await w.engine.openLink(l.id, `8.8.8.${i}`)).checkout_url, urls[i]!.checkout_url, l.reference);
  await pay(w, await open(w, a.id));
  await Promise.all([ask(w, a.id), w.engine.openLink(b.id, "7.7.7.9"), w.engine.setLinkActive(id, c.id, false), make(w, { reference: "INV-10" })]);
  assert.deepEqual(await states(w, a.id), ["paid", "due", "later"]);
  assert.equal((await shown(w, c.id)).active, false);
  assert.equal((await w.engine.links(id)).length, 4);
});

for (const staged of [true, false])
  test(`${staged ? "a part" : "an invoice"} paid short asks for what's missing, never the whole price again`, async () => {
    const w = await world(fresh());
    const l = staged ? await make(w) : await make(w, { parts: undefined, amountCents: 3_000 });
    const o = await open(w, l.id);
    await pay(w, { ...o, cents: 2_000 });
    w.advance(2 * 3_600_000);
    await w.engine.tick();
    const again = new URL((await w.engine.openLink(l.id, "9.1.1.1")).checkout_url);
    assert.equal(again.searchParams.get("session"), o.id);
    assert.equal((await w.engine.checkout(again.hash.slice(1))).short?.missingCents, 1_000);
    w.advance(DAY);
    await pay(w, { ...o, cents: 1_000 });
    await assert.rejects(w.engine.openLink(l.id, "9.1.1.2"), /already paid/, "the top-up finished it");
  });

test("paid short and left until its address is no longer watched: a person settles it, the customer isn't charged again", async () => {
  const w = await world(fresh());
  const l = await make(w);
  const o = await open(w, l.id);
  await pay(w, { ...o, cents: 2_000 });
  w.advance(10 * DAY);
  await w.engine.tick();
  await assert.rejects(w.engine.openLink(l.id, "9.2.1.1"), /partly paid/);
});

test("a link opened every day for a year doesn't grow the business's record without end", async () => {
  const store = new MemoryStore();
  const w = await world({ ...fresh(), store });
  const l = await make(w);
  for (let i = 0; i < 365; i++) {
    await w.engine.openLink(l.id, `d${i}`);
    w.advance(DAY);
    await w.engine.tick();
  }
  const tried = (await store.getMerchant(w.reg.merchant.id))!.links![0]!.parts![0]!.tried!;
  assert.ok(tried.length <= 50, `${tried.length} kept`);
});
