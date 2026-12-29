/** Invoices that remind their customer until they're paid, and links that prove a payment. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { deposit, usdcArb, world } from "./helpers.js";

const DAY = 86_400_000;
const PAYER = "0x8626f6940E2eb28930eFb4CeF49B2d1F2C9C1199";
type W = Awaited<ReturnType<typeof world>>;
const invoice = (w: W, dueDays = 10, over = {}) => w.engine.createLink(w.reg.merchant.id, { label: "Logo design", amountCents: 12_900, once: true, bill: { to: " Pat@Client.Example ", dueAt: new Date(w.now().getTime() + dueDays * DAY) }, ...over });
const days = async (w: W) => (await w.engine.dueReminders()).map((r) => r.day);
const token = (url: string) => url.split("#")[1] as string;
async function open(w: W, linkId: string, ip = "3.3.3.3") {
  const t = token((await w.engine.openLink(linkId, ip)).checkout_url);
  const v = await w.engine.quote(t, { chain: "arbitrum", token: usdcArb.address, mode: "deposit" });
  return { t, address: v.quote!.depositAddress!, id: v.id };
}
async function pay(w: W, o: { address: string }, over = {}) {
  await w.engine.ingestDeposit("arbitrum", o.address, deposit({ txHash: `0x${"a".repeat(64)}`, token: usdcArb.address, senders: [PAYER], depth: 500, seenAt: w.now(), ...over }));
  await w.engine.tick();
}

test("an unpaid invoice is reminded before, on and after its due date, once each, then never again", async () => {
  const w = await world();
  const l = await invoice(w);
  assert.equal(l.bill!.to, "pat@client.example");
  assert.deepEqual(await days(w), []);
  const got: [number, number][] = [];
  for (let d = 1; d <= 40; d++) {
    w.advance(DAY);
    for (const day of await days(w)) got.push([d, day]);
    assert.deepEqual(await days(w), [], "run again at once: nothing");
  }
  assert.deepEqual(got, [[7, -3], [10, 0], [13, 3], [17, 7], [24, 14]]);
  const [after] = await w.engine.links(w.reg.merchant.id);
  assert.equal(after!.bill!.ended, "done");
  assert.equal(after!.bill!.to, undefined, "the address is gone once it's over");
});

test("a short due date skips the early reminder, and downtime sends one reminder, not a pile", async () => {
  const w = await world();
  await invoice(w, 2);
  w.advance(DAY);
  assert.deepEqual(await days(w), []);
  w.advance(9 * DAY);
  assert.deepEqual(await days(w), [7]);
  assert.deepEqual(await days(w), []);
});

test("nobody who has paid, or whose money is on its way, is reminded", async () => {
  const w = await world({ aged: true });
  const l = await invoice(w);
  w.advance(7 * DAY);
  const o = await open(w, l.id);
  await pay(w, o, { depth: 0 });
  assert.deepEqual(await days(w), [], "still confirming");
  await pay(w, o);
  assert.deepEqual(await days(w), []);
  const [x] = await w.engine.links(w.reg.merchant.id);
  assert.deepEqual([x!.bill!.ended, x!.bill!.to], ["paid", undefined]);
});

test("paid long ago in a busy shop: still known to be paid, for a plan's invoice too", async () => {
  const w = await world({ aged: true });
  const id = w.reg.merchant.id;
  await w.engine.createPlan(id, { label: "Retainer", amountCents: 12_900, every: "month", customer: "pat@client.example", dueDays: 10 });
  const link = (await w.engine.runBilling()).issued[0]!.link;
  assert.equal(link.bill!.to, "pat@client.example", "a plan's invoices are reminded as well");
  await pay(w, await open(w, link.id));
  // More checkouts than either job looks back over.
  w.engine["store"].sessionsFor = async () => [];
  w.advance(12 * DAY);
  assert.deepEqual(await days(w), []);
  const r = await w.engine.runBilling();
  assert.deepEqual([r.paid, r.overdue], [1, 0]);
});

test("stopping: the customer, the business, a switched-off link and a paused project all end or hold them", async () => {
  const w = await world();
  const id = w.reg.merchant.id;
  const [a, b, c] = [await invoice(w), await invoice(w), await invoice(w)];
  assert.equal((await w.engine.customerStopsReminders(a.id, "4.4.4.4")).merchantName, w.reg.merchant.name);
  assert.equal((await w.engine.stopReminders(id, b.id)).bill!.ended, "business");
  await w.engine.setLinkActive(id, c.id, false);
  w.advance(7 * DAY);
  assert.deepEqual(await days(w), []);
  const links = await w.engine.links(id);
  assert.deepEqual(links.find((l) => l.id === a.id)!.bill, { dueAt: a.bill!.dueAt, sent: [], ended: "customer" });
  await w.engine.setLinkActive(id, c.id, true);
  await w.engine.setPaused(id, true);
  assert.deepEqual(await days(w), []);
  await w.engine.setPaused(id, false);
  assert.deepEqual(await days(w), [-3]);
  await assert.rejects(w.engine.stopReminders(id, "plinkt_nosuchlink"), /no such link/);
});

test("reminders are refused where they make no sense", async () => {
  const w = await world();
  const to = "pat@client.example";
  const soon = new Date(w.now().getTime() + 5 * DAY);
  await assert.rejects(invoice(w, 5, { once: false }), /only an invoice/);
  await assert.rejects(invoice(w, 5, { bill: { to: "x@y.example\nBcc: z@evil.example", dueAt: soon } }), /email/);
  await assert.rejects(invoice(w, 5, { bill: { to, dueAt: w.now() } }), /next year/);
  await assert.rejects(invoice(w, 5, { bill: { to, dueAt: soon }, expiresAt: new Date(soon.getTime() - DAY) }), /before it's due/);
});

/* ---------- proof of payment ---------- */

test("proof exists only once paid, shows the payment, and follows a refund", async () => {
  const w = await world({ aged: true });
  const l = await w.engine.createLink(w.reg.merchant.id, { label: "Logo design", amountCents: 12_900, once: true });
  const o = await open(w, l.id);
  await assert.rejects(w.engine.proofLink(o.t), /once it's confirmed/);
  await pay(w, o);
  const { url } = await w.engine.proofLink(o.t);
  assert.equal((await w.engine.proofLink(o.t)).url, url, "the same link each time");
  assert.equal((await w.engine.proofLinkFor(w.reg.merchant.id, o.id)).url, url);
  const tok = url.split("/p/")[1]!;
  assert.match(tok, /^sess_.+\.prft_[A-Za-z0-9_-]{32}$/);
  const p = await w.engine.proof(tok, "5.5.5.5");
  assert.deepEqual([p.state, p.amountCents, p.merchantDomain, p.txHash, p.testMode], ["paid", 12_900, w.reg.merchant.domain, `0x${"a".repeat(64)}`, true]);

  const st = (await w.engine["store"].getSession(o.id))!;
  const refund = { id: "rfdt_1", amountCents: 900, to: PAYER, chain: "arbitrum", symbol: "USDC", status: "confirmed", createdAt: w.now() };
  await w.engine["store"].saveSession({ ...st.value, refunds: [refund] } as never, st.version, []);
  assert.deepEqual([(await w.engine.proof(tok, "5.5.5.5")).state, (await w.engine.proof(tok, "5.5.5.5")).refundedCents], ["part_refunded", 900]);
  const again = (await w.engine["store"].getSession(o.id))!;
  await w.engine["store"].saveSession({ ...again.value, refunds: [{ ...refund, amountCents: 12_900 }] } as never, again.version, []);
  assert.equal((await w.engine.proof(tok, "5.5.5.5")).state, "refunded");
});

test("ATTACK: a proof link can't be guessed, made for someone else's payment, or used on a payment that is held or gone", async () => {
  const w = await world({ aged: true });
  const l = await w.engine.createLink(w.reg.merchant.id, { label: "Logo design", amountCents: 12_900, once: true });
  const o = await open(w, l.id);
  // Before a proof exists, an empty secret must not match.
  for (const t of [`${o.id}.prft_`, `${o.id}.prft_${"A".repeat(32)}`, `${o.id}.prf_${"A".repeat(32)}`, "x", `${o.id}`]) await assert.rejects(w.engine.proof(t, "6.6.6.6"), /no such payment/);
  await pay(w, o);
  const tok = (await w.engine.proofLink(o.t)).url.split("/p/")[1]!;
  await assert.rejects(w.engine.proof(tok.slice(0, -1) + (tok.endsWith("A") ? "B" : "A"), "6.6.6.6"), /no such payment/);
  await assert.rejects(w.engine.proofLinkFor("mer_someoneelse", o.id), /not found/);
  for (const [state, shown] of [["held", "checking"], ["expired", "not_paid"], ["awaiting_payment", "not_paid"], ["failed", "paid"]] as const) {
    const st = (await w.engine["store"].getSession(o.id))!;
    await w.engine["store"].saveSession({ ...st.value, state } as never, st.version, []);
    const p = await w.engine.proof(tok, "7.7.7.7");
    assert.equal(p.state, shown, state);
    if (shown !== "paid") assert.equal(p.txHash, undefined);
  }
});

/* ---------- income record ---------- */

test("an income record adds up real payments by month, shows gaps and who dominates, and never names a customer", async () => {
  const w = await world({ aged: true });
  const id = w.reg.merchant.id;
  const { share, url } = await w.engine.shareIncome(id, { label: "Bank", months: 3, days: 30 });
  assert.equal("secret" in share, false);
  const tok = url.split("/i/")[1]!;
  const none = await w.engine.incomeRecord(tok, "8.8.8.8");
  assert.deepEqual([none.months.length, none.receivedCents, none.payers, none.topPayerBps], [3, 0, 0, 0]);

  const l = await w.engine.createLink(id, { label: "Secret client work", amountCents: 12_900, once: true });
  const o = await open(w, l.id);
  assert.equal((await w.engine.incomeRecord(tok, "8.8.8.8")).payments, 0, "an open checkout is not income");
  await pay(w, o);
  const r = await w.engine.incomeRecord(tok, "8.8.8.8");
  assert.deepEqual([r.receivedCents, r.payments, r.payers, r.topPayerBps, r.testMode], [12_900, 1, 1, 10_000, true]);
  assert.equal(r.months[0]!.receivedCents, 12_900);
  assert.equal(r.months[0]!.month, w.now().toISOString().slice(0, 7));
  assert.doesNotMatch(JSON.stringify(r), /Secret client|0x8626/i);
});

test("ATTACK: an income link ends, can be turned off, can't be guessed, and never shows a total that leaves payments out", async () => {
  const w = await world();
  const id = w.reg.merchant.id;
  const a = await w.engine.shareIncome(id, { label: "Bank", months: 6, days: 7 });
  const b = await w.engine.shareIncome(id, { label: "Landlord", months: 12, days: 90 });
  const [ta, tb] = [a.url.split("/i/")[1]!, b.url.split("/i/")[1]!];
  const swapped = `${tb.split(".").slice(0, 2).join(".")}.${ta.split(".")[2]}`;
  for (const t of [swapped, `${id}.${a.share.id}.`, "x"]) await assert.rejects(w.engine.incomeRecord(t, "9.9.9.9"), /no such record/);
  await w.engine.unshareIncome(id, b.share.id);
  await assert.rejects(w.engine.incomeRecord(tb, "9.9.9.9"), /no such record/);
  await w.engine.incomeRecord(ta, "9.9.9.9");
  w.engine["store"].sessionsFor = async (_m: string, n: number) => Array.from({ length: n }, () => ({}) as never);
  await assert.rejects(w.engine.incomeRecord(ta, "9.9.9.9"), /too many payments/);
  w.advance(8 * DAY);
  await assert.rejects(w.engine.incomeRecord(ta, "9.9.9.9"), /no such record/);
  assert.deepEqual(await w.engine.incomeShares(id), []);
  await assert.rejects(w.engine.shareIncome(id, { label: "x", months: 5, days: 7 }), /3, 6 or 12/);
  await assert.rejects(w.engine.shareIncome(id, { label: "x", months: 3, days: 400 }), /1 to 90/);
});
