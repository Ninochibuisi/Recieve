import assert from "node:assert/strict";
import { test } from "node:test";
import { FEE_BPS, FEE_MIN_CENTS, centsToUnits, feeCents, minFeeUnits, settlementAsset, splitFee } from "@recievr/core";
import { EngineError, RECEIPT_CONSENT, type ReceiptMail } from "../src/index.js";
import { HOT, MERCHANT, sandboxWorld } from "./sandbox-world.js";

const usdc = settlementAsset("arbitrum", "USDC");

test("the fee is 1%, at least 25 cents, never more than the payment", () => {
  assert.equal(FEE_BPS, 100);
  assert.equal(FEE_MIN_CENTS, 25);
  const min = minFeeUnits(usdc);
  assert.equal(min, centsToUnits(25, usdc.decimals));
  // $120: 1% is $1.20, above the minimum.
  assert.equal(splitFee(centsToUnits(12_000, 6), FEE_BPS, min).fee, centsToUnits(120, 6));
  // $10: 1% is 10 cents, so the minimum applies.
  assert.equal(splitFee(centsToUnits(1_000, 6), FEE_BPS, min).fee, centsToUnits(25, 6));
  // Never more than what arrived.
  assert.equal(splitFee(centsToUnits(10, 6), FEE_BPS, min).merchant, 0n);
  // A token that isn't a dollar coin has no minimum.
  assert.equal(minFeeUnits({ class: "native", decimals: 18 }), 0n);
  assert.equal(feeCents(1_000, FEE_BPS, 25), 25);
  assert.equal(feeCents(12_000, FEE_BPS, 25), 120);
  assert.equal(feeCents(10, FEE_BPS, 25), 10);
});

test("a small payment pays the minimum fee; the merchant gets the rest", async () => {
  const w = await sandboxWorld();
  const p = await w.project();
  const c = await w.engine.createSession(p.apiKey, { amount_cents: 1_000, reference: "Small" }, "idem-small-0001");
  const s = await w.sim.simulate(p.apiKey, c.id, "paid");
  assert.equal(s.state, "settled");
  const paid = w.chain.balanceOf("arbitrum", usdc.address, MERCHANT);
  assert.equal(paid, s.quote!.payAmount - centsToUnits(25, 6));
  assert.equal(w.chain.balanceOf("arbitrum", usdc.address, HOT), centsToUnits(25, 6));
});

test("a receipt needs the customer's agreement and a real address", async () => {
  const sent: ReceiptMail[] = [];
  const w = await sandboxWorld({ receipts: { sent } });
  const p = await w.project();
  const c = await w.checkout(p.apiKey);
  const view = await w.engine.checkout(c.client_token);
  assert.equal(view.receipts, true);
  await assert.rejects(w.engine.requestReceipt(c.client_token, { email: "alex@example.com", consent: false }), (e) => e instanceof EngineError && e.code === "INVALID_REQUEST");
  await assert.rejects(w.engine.requestReceipt(c.client_token, { email: "not an email", consent: true }), (e) => e instanceof EngineError && e.code === "INVALID_REQUEST");
  assert.match(RECEIPT_CONSENT, /only to send you the receipt/);
  // The language the promise was read in is kept with its version.
  await w.engine.requestReceipt(c.client_token, { email: "alex@example.com", consent: true, lang: "es" });
  assert.match((await w.engine.session(c.id))!.receipt!.consentVersion, /^\d{4}-\d{2}-\d{2}\/es$/);
});

test("asked before paying: sent once the payment is final, then the address is gone", async () => {
  const sent: ReceiptMail[] = [];
  const w = await sandboxWorld({ receipts: { sent }, siteUrl: "https://recievr.example" });
  const p = await w.project();
  const c = await w.checkout(p.apiKey);
  const v = await w.engine.requestReceipt(c.client_token, { email: "alex@example.com", consent: true });
  assert.deepEqual(v.receipt, { to: "a•••@example.com", status: "waiting" });
  assert.equal(sent.length, 0, "nothing goes out before the payment is final");

  await w.sim.simulate(p.apiKey, c.id, "paid");
  await w.engine.tick();
  assert.equal(sent.length, 1);
  const m = sent[0]!;
  assert.equal(m.to, "alex@example.com");
  assert.equal(m.merchantName, "Northwind Audio");
  assert.equal(m.amountCents, 12_900);
  assert.equal(m.reference, "Order 1042");
  assert.equal(m.testMode, true);
  assert.match(m.invite ?? "", /^https:\/\/recievr\.example\/\?ref=/);
  assert.equal(m.paidWith?.symbol, "USDC");

  const s = await w.engine.session(c.id);
  assert.equal(s!.receipt!.email, undefined, "the session no longer holds the address");
  assert.ok(s!.receipt!.sentAt);
  const raw = JSON.stringify(await w.store.outboxFor(s!.merchantId));
  assert.doesNotMatch(raw, /alex@example\.com/, "the outbox no longer holds it either");
  assert.equal((await w.engine.checkout(c.client_token)).receipt?.status, "sent");

  // The merchant never sees it among its webhooks, and it goes out only once.
  assert.ok((await w.engine.webhookDeliveries(s!.merchantId)).every((o) => !o.receipt));
  assert.deepEqual(w.events(), ["checkout.session.completed", "payout.settled"]);
  await w.engine.tick();
  assert.equal(sent.length, 1);
  await assert.rejects(w.engine.requestReceipt(c.client_token, { email: "alex@example.com", consent: true }), (e) => e instanceof EngineError && e.code === "SESSION_CLOSED");
});

test("asked after paying: queued at once", async () => {
  const sent: ReceiptMail[] = [];
  const w = await sandboxWorld({ receipts: { sent } });
  const p = await w.project();
  const c = await w.checkout(p.apiKey);
  await w.sim.simulate(p.apiKey, c.id, "paid");
  const v = await w.engine.requestReceipt(c.client_token, { email: "sam@example.org", consent: true });
  assert.equal(v.receipt?.status, "queued");
  await w.engine.tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.invite, undefined, "no invitation without a public site");
});

test("a mail server that keeps refusing: retried, then given up, and the address wiped", async () => {
  const sent: ReceiptMail[] = [];
  const w = await sandboxWorld({ receipts: { sent, fail: () => true } });
  const p = await w.project();
  const c = await w.checkout(p.apiKey);
  await w.engine.requestReceipt(c.client_token, { email: "alex@example.com", consent: true });
  await w.sim.simulate(p.apiKey, c.id, "paid");
  for (let i = 0; i < 15; i++) {
    await w.engine.tick();
    w.advance(2 * 24 * 3600_000);
  }
  const s = await w.engine.session(c.id);
  assert.ok(s!.receipt!.failedAt);
  assert.doesNotMatch(JSON.stringify(await w.store.outboxFor(s!.merchantId)), /alex@example\.com/);
});

test("without a mail setup, receipts aren't offered", async () => {
  const w = await sandboxWorld();
  const p = await w.project();
  const c = await w.checkout(p.apiKey);
  assert.equal((await w.engine.checkout(c.client_token)).receipts, undefined);
  await assert.rejects(w.engine.requestReceipt(c.client_token, { email: "alex@example.com", consent: true }), (e) => e instanceof EngineError && e.code === "INVALID_REQUEST");
});

test("$1,000 or more: the customer gives a name and country before picking a token; sanctioned countries can't pay", async () => {
  const w = await sandboxWorld();
  const p = await w.project();
  const small = await w.engine.createSession(p.apiKey, { amount_cents: 99_999, reference: "Small" }, "idem-payer-small-1");
  assert.equal((await w.engine.checkout(small.client_token)).payerDetails, undefined);
  const big = await w.engine.createSession(p.apiKey, { amount_cents: 100_000, reference: "Big" }, "idem-payer-big-001");
  assert.equal((await w.engine.checkout(big.client_token)).payerDetails, "needed");
  await assert.rejects(w.engine.quote(big.client_token, { chain: "arbitrum", token: usdc.address, mode: "wallet" }), (e) => e instanceof EngineError && e.code === "QUOTE_REFUSED");
  await assert.rejects(w.engine.setPayer(big.client_token, { name: "A", country: "GB" }), (e) => e instanceof EngineError && e.code === "INVALID_REQUEST");
  await assert.rejects(w.engine.setPayer(big.client_token, { name: "Alex Doe", country: "IR" }), (e) => e instanceof EngineError && e.code === "FORBIDDEN");
  const v = await w.engine.setPayer(big.client_token, { name: "  Alex   Doe ", country: "gb" });
  assert.equal(v.payerDetails, "given");
  const q = await w.engine.quote(big.client_token, { chain: "arbitrum", token: usdc.address, mode: "deposit" });
  assert.ok(q.quote);
  const stored = await w.store.getSession(big.id);
  assert.deepEqual([stored!.value.payer?.name, stored!.value.payer?.country], ["Alex Doe", "GB"]);
});
