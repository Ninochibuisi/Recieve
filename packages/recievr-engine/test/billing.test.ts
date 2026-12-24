import assert from "node:assert/strict";
import { test } from "node:test";
import { nextPeriod } from "../src/engine.js";
import { deposit, usdcArb, world } from "./helpers.js";

const DAY = 86_400_000;
const PAYER = "0x8626f6940E2eb28930eFb4CeF49B2d1F2C9C1199";

test("a monthly plan bills on the same day each month, or the month's last day when it's shorter", () => {
  const jan31 = new Date(Date.UTC(2027, 0, 31, 9, 0));
  const feb = nextPeriod(jan31, "month", 31);
  assert.equal(feb.toISOString(), "2027-02-28T09:00:00.000Z");
  assert.equal(nextPeriod(feb, "month", 31).toISOString(), "2027-03-31T09:00:00.000Z", "back to the 31st, not stuck on the 28th");
  assert.equal(nextPeriod(new Date(Date.UTC(2027, 11, 15)), "month", 15).toISOString(), "2028-01-15T00:00:00.000Z");
  assert.equal(nextPeriod(jan31, "week", 31).toISOString(), "2027-02-07T09:00:00.000Z");
});

test("a plan is checked like an invoice: a name, a real email address, sensible amounts and days to pay", async () => {
  const w = await world();
  const id = w.reg.merchant.id;
  const base = { label: "Monthly retainer", amountCents: 50_000, every: "month" as const, customer: "pat@client.example" };
  await assert.rejects(w.engine.createPlan(id, { ...base, label: " " }), /name/);
  await assert.rejects(w.engine.createPlan(id, { ...base, customer: "not an email" }), /email/);
  await assert.rejects(w.engine.createPlan(id, { ...base, customer: "a@b.example\nBcc: x@evil.example" }), /email/);
  await assert.rejects(w.engine.createPlan(id, { ...base, amountCents: 50 }), /from 100/);
  await assert.rejects(w.engine.createPlan(id, { ...base, every: "day" as "week" }), /every week or every month/);
  await assert.rejects(w.engine.createPlan(id, { ...base, every: "week", dueDays: 14 }), /up to 7 days/);
  await assert.rejects(w.engine.createPlan(id, { ...base, startAt: new Date(w.now().getTime() - DAY) }), /within the next year/);
  const plan = await w.engine.createPlan(id, { ...base, customer: " Pat@Client.Example " });
  assert.equal(plan.customer, "pat@client.example");
  assert.match(plan.id, /^plant_/);
});

test("the billing job sends each invoice once when it's due, follows payment from the real checkout, and marks late ones overdue", async () => {
  const w = await world();
  const id = w.reg.merchant.id;
  const plan = await w.engine.createPlan(id, { label: "Studio hire", items: [{ label: "Room", quantity: 4, unitCents: 2_500 }], every: "week", customer: "pat@client.example", dueDays: 3 });

  const first = await w.engine.runBilling();
  assert.equal(first.issued.length, 1);
  const inv1 = first.issued[0]!;
  assert.equal(inv1.invoice.number, 1);
  assert.equal(inv1.link.amountCents, 10_000);
  assert.equal(inv1.link.reference, "Studio hire #1");
  assert.equal(inv1.link.once, true);
  assert.equal((await w.engine.runBilling()).issued.length, 0, "run again at once: nothing more is sent");

  // The customer pays invoice 1 through its link.
  const open = await w.engine.openLink(inv1.link.id, "3.3.3.3");
  const token = open.checkout_url.split("#")[1] as string;
  const q = await w.engine.quote(token, { chain: "arbitrum", token: usdcArb.address, mode: "deposit" });
  await w.engine.ingestDeposit("arbitrum", q.quote!.depositAddress!, deposit({ txHash: "0xbill1", token: usdcArb.address, amount: BigInt(q.quote!.payAmount), senders: [PAYER], depth: 300, seenAt: w.now() }));
  await w.engine.tick();
  const paid = await w.engine.runBilling();
  assert.equal(paid.paid, 1);
  assert.equal((await w.engine.plans(id))[0]?.invoices[0]?.state, "paid");

  // A week on, invoice 2 goes out; nobody pays it, and three days later it's overdue, once.
  w.advance(7 * DAY);
  const second = await w.engine.runBilling();
  assert.deepEqual(second.issued.map((x) => x.invoice.number), [2]);
  w.advance(3 * DAY + 1);
  assert.equal((await w.engine.runBilling()).overdue, 1);
  assert.equal((await w.engine.runBilling()).overdue, 0, "told once");
  const [now] = await w.engine.plans(id);
  assert.deepEqual(now?.invoices.map((i) => [i.number, i.state]), [[2, "overdue"], [1, "paid"]]);

  // Webhooks, in order, for the business's own system.
  const types = (await w.engine.webhookLog(id)).map((o) => o.event.type).filter((t) => t.startsWith("billing."));
  assert.deepEqual(types.sort(), ["billing.invoice_overdue", "billing.invoice_paid", "billing.invoice_sent", "billing.invoice_sent"].sort());
  assert.equal(plan.id, now?.id);
});

test("a late run catches up one invoice, not one per missed week, and keeps the plan's own dates", async () => {
  const w = await world();
  const id = w.reg.merchant.id;
  const start = w.now();
  await w.engine.createPlan(id, { label: "Retainer", amountCents: 1_000, every: "week", customer: "pat@client.example" });
  await w.engine.runBilling();
  w.advance(22 * DAY);
  const run = await w.engine.runBilling();
  assert.equal(run.issued.length, 1, "the customer isn't sent three invoices at once");
  assert.equal((await w.engine.plans(id))[0]?.nextAt.getTime(), start.getTime() + 28 * DAY);
});

test("a stopped plan sends nothing more, and one with a set number of invoices stops by itself", async () => {
  const w = await world();
  const id = w.reg.merchant.id;
  const stop = await w.engine.createPlan(id, { label: "Cancel me", amountCents: 1_000, every: "week", customer: "pat@client.example" });
  const two = await w.engine.createPlan(id, { label: "Two payments", amountCents: 1_000, every: "week", customer: "pat@client.example", maxInvoices: 2 });
  await w.engine.cancelPlan(id, stop.id);
  for (let i = 0; i < 4; i++) {
    await w.engine.runBilling();
    w.advance(7 * DAY);
  }
  const plans = await w.engine.plans(id);
  assert.equal(plans.find((p) => p.id === stop.id)?.issued, 0);
  const t = plans.find((p) => p.id === two.id);
  assert.equal(t?.issued, 2);
  assert.equal(t?.active, false);
  await assert.rejects(w.engine.cancelPlan(id, "plant_nope"), /no such plan/);
});

test("two runs at once still send each invoice only once", async () => {
  const w = await world();
  const id = w.reg.merchant.id;
  await w.engine.createPlan(id, { label: "Retainer", amountCents: 1_000, every: "month", customer: "pat@client.example" });
  const [a, b] = await Promise.all([w.engine.runBilling(), w.engine.runBilling()]);
  assert.equal(a.issued.length + b.issued.length, 1);
  assert.equal((await w.engine.links(id)).length, 1);
});
