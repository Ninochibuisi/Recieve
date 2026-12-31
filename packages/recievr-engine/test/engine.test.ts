import assert from "node:assert/strict";
import { test } from "node:test";
import { CHAINS, NATIVE, verifyWebhook, type ChainId } from "@recievr/core";
import { EngineError, RecievrEngine, SUBSCRIBABLE_EVENTS, refundToken, toleranceFor, withFee } from "../src/index.js";
import { FEE_BPS, FEE_MIN_CENTS, feeCents } from "@recievr/core";
import { DEPOSIT_TRON, HOT_ARB, HOT_TRON, MERCHANT_ADDR, deposit, ethArb, newCheckout, routerEvent, usdcArb, usdtTron, world } from "./helpers.js";

/* ---------- merchant onboarding and API ---------- */

test("onboarding refuses unsafe webhook URLs, bad origins and unchecked payout addresses", async () => {
  const w = await world();
  const base = { name: "X", domain: "x.example", allowedOrigins: ["https://x.example"], webhookUrl: "https://x.example/h", settlement: { chain: "arbitrum" as ChainId, symbol: "USDC", address: MERCHANT_ADDR } };
  await assert.rejects(() => w.engine.registerMerchant({ ...base, webhookUrl: "https://169.254.169.254/latest" }), /webhook URL/);
  await assert.rejects(() => w.engine.registerMerchant({ ...base, allowedOrigins: ["https://x.example/path"] }), /origins/);
  await assert.rejects(() => w.engine.registerMerchant({ ...base, settlement: { ...base.settlement, address: MERCHANT_ADDR.toLowerCase() } }), /settlement address/);
  assert.match(w.reg.apiKey, /^rcsk_test_/);
});

test("launch limits: one checkout and a project's day are capped; the day frees up after 24 hours", async () => {
  const w = await world({ limits: { max: 500_000, daily: 1_000_000 } });
  const make = (cents: number, n: string) => w.engine.createSession(w.reg.apiKey, { amount_cents: cents, reference: n }, `limit-${n}-0000`);
  await assert.rejects(make(500_001, "big"), /at most \$5,000 for now/);
  await make(500_000, "a");
  await make(400_000, "b");
  await assert.rejects(make(200_000, "c"), /at most \$10,000 in checkouts a day for now; \$1,000 is left/);
  await make(100_000, "d");
  await assert.rejects(make(100, "e"), /\$0 is left/);
  w.advance(24 * 3600_000 + 1);
  await make(500_000, "f");
});

test("launch limits hold when many checkouts arrive at the same moment", async () => {
  const w = await world({ limits: { max: 500_000, daily: 1_000_000 } });
  const all = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => w.engine.createSession(w.reg.apiKey, { amount_cents: 500_000, reference: `race-${i}` }, `race-${i}-00000`)));
  const made = all.filter((r) => r.status === "fulfilled").length;
  assert.equal(made, 2, `the day's $10,000 allows two $5,000 checkouts, not ${made}`);
});

test("business limits: replace the launch limits and count the month across every project of the business", async () => {
  const w = await world({ limits: { max: 500_000, daily: 1_000_000 } });
  const second = await w.engine.registerMerchant({ name: "Y", domain: "y.example", allowedOrigins: ["https://y.example"], webhookUrl: "https://y.example/h", settlement: { chain: "arbitrum", symbol: "USDC", address: MERCHANT_ADDR } });
  const ids = [w.reg.merchant.id, second.merchant.id];
  await w.engine.setBusinessLimits(ids, { perCheckoutCents: 100_000, monthlyCents: 500_000 });
  const make = (key: string, cents: number, n: string) => w.engine.createSession(key, { amount_cents: cents, reference: n }, `biz-${n}-0000`);
  await assert.rejects(make(w.reg.apiKey, 100_001, "big"), /at most \$1,000 at this business's verification level/);
  for (let i = 0; i < 3; i++) await make(w.reg.apiKey, 100_000, `a${i}`);
  await make(second.apiKey, 100_000, "b0");
  // the other project's checkouts count too
  await assert.rejects(make(second.apiKey, 100_000 + 1, "b1"), /at most/);
  await make(second.apiKey, 100_000, "b2");
  await assert.rejects(make(w.reg.apiKey, 100, "over"), /\$5,000 in checkouts over 30 days.*\$0 is left/);
  assert.deepEqual(await w.engine.limitUsage(second.merchant.id), { perCheckoutCents: 100_000, totalCents: 500_000, usedCents: 500_000, window: "month" });
  w.advance(30 * 86_400_000 + 1);
  await make(second.apiKey, 100_000, "later");
  // raising the level lifts both; taking the limits off brings the launch limits back
  await w.engine.setBusinessLimits(ids, { perCheckoutCents: 1_000_000, monthlyCents: 5_000_000 });
  await make(w.reg.apiKey, 900_000, "raised");
  await w.engine.setBusinessLimits(ids, null);
  await assert.rejects(make(w.reg.apiKey, 500_001, "off"), /for now/);
});

test("business limits hold when many checkouts arrive at once across two projects", async () => {
  const w = await world();
  const second = await w.engine.registerMerchant({ name: "Y", domain: "y.example", allowedOrigins: ["https://y.example"], webhookUrl: "https://y.example/h", settlement: { chain: "arbitrum", symbol: "USDC", address: MERCHANT_ADDR } });
  await w.engine.setBusinessLimits([w.reg.merchant.id, second.merchant.id], { monthlyCents: 1_000_000 });
  const keys = [w.reg.apiKey, second.apiKey];
  const all = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => w.engine.createSession(keys[i % 2] as string, { amount_cents: 500_000, reference: `brace-${i}` }, `brace-${i}-0000`)));
  assert.equal(all.filter((r) => r.status === "fulfilled").length, 2);
});

test("sessions need a valid key, are idempotent and rate limited", async () => {
  const w = await world();
  await assert.rejects(() => w.engine.createSession("rcsk_test_AAAAAAAAAAAA_" + "a".repeat(43), { amount_cents: 100, reference: "x" }, "idem-00001"), EngineError);
  const a = await w.engine.createSession(w.reg.apiKey, { amount_cents: 12_900, reference: "Order 1" }, "idem-same-1");
  const b = await w.engine.createSession(w.reg.apiKey, { reference: "Order 1", amount_cents: 12_900 }, "idem-same-1");
  assert.equal(a.id, b.id, "a retried request returns the same session");
  await assert.rejects(() => w.engine.createSession(w.reg.apiKey, { amount_cents: 13_000, reference: "Order 1" }, "idem-same-1"), /different request/);
  await assert.rejects(() => w.engine.createSession(w.reg.apiKey, { amount_cents: 1.5, reference: "x" }, "idem-float-1"), /whole number/);
  let limited = false;
  for (let i = 0; i < 80 && !limited; i++) {
    try {
      await newCheckout(w);
    } catch (e) {
      limited = e instanceof EngineError && e.code === "RATE_LIMITED";
    }
  }
  assert.ok(limited, "a burst of session creation hits the limit");
});

test("the checkout link carries its token in the fragment, which browsers never send to servers", async () => {
  const w = await world();
  const s = await newCheckout(w);
  assert.ok(s.checkout_url.includes(`#${s.client_token}`));
  assert.ok(!s.checkout_url.split("#")[0]!.includes(s.client_token));
  const view = (await w.engine.checkout(s.client_token));
  assert.equal(view.merchant.domain, "northwind.example");
  assert.equal(view.state, "open");
});

test("checkout settings: networks a shop takes, how long a checkout stays open, its colour", async () => {
  const w = await world({ aged: true });
  const id = w.reg.merchant.id;
  await assert.rejects(w.engine.updateMerchant(id, { settings: { networks: [] } }), /at least one network/);
  await assert.rejects(w.engine.updateMerchant(id, { settings: { networks: ["nowhere" as ChainId] } }), /at least one network/);
  await assert.rejects(w.engine.updateMerchant(id, { settings: { checkoutMinutes: 5 } }), /15 to 1440 minutes/);
  await assert.rejects(w.engine.updateMerchant(id, { settings: { color: "red;}" } }), /hex code/);
  await w.engine.updateMerchant(id, { settings: { networks: ["tron"], checkoutMinutes: 30, color: "#1A6CFF" } });
  const s = await newCheckout(w);
  const v = await w.engine.checkout(s.client_token);
  assert.deepEqual(v.merchant.networks, ["tron"]);
  assert.equal(v.merchant.color, "#1a6cff");
  assert.equal(Date.parse(s.expires_at) - Date.parse(v.expiresAt) === 0 ? Date.parse(s.expires_at) : 0, Date.parse(v.expiresAt));
  assert.ok(Math.abs(Date.parse(s.expires_at) - (w.engine as unknown as { ports: { clock: { now(): Date } } }).ports.clock.now().getTime() - 30 * 60_000) < 1000);
  await assert.rejects(w.engine.quote(s.client_token, { chain: "arbitrum", token: NATIVE, mode: "wallet" }), /doesn't take payments on this network/);
  // back to every network
  await w.engine.updateMerchant(id, { settings: {} });
  await w.engine.quote(s.client_token, { chain: "arbitrum", token: NATIVE, mode: "wallet" });
});

test("customer pays the fee: the checkout asks for price plus fee, and the business still gets its full price", async () => {
  for (let base = 100; base < 200_000; base += 37) {
    const g = withFee(base, FEE_BPS, FEE_MIN_CENTS);
    assert.ok(g - feeCents(g, FEE_BPS, FEE_MIN_CENTS) >= base, `${base}: never short`);
    assert.ok(g - 1 - feeCents(g - 1, FEE_BPS, FEE_MIN_CENTS) < base, `${base}: never more than needed`);
  }
  const w = await world();
  await w.engine.updateMerchant(w.reg.merchant.id, { settings: { customerPaysFee: true } });
  const s = await w.engine.createSession(w.reg.apiKey, { amount_cents: 10_000, reference: "fee-1" }, "fee-payer-0001");
  assert.equal(s.amount_cents, 10_101);
  assert.equal(s.fee_cents, 101);
  const v = await w.engine.checkout(s.client_token);
  assert.equal(v.amountCents, 10_101);
  assert.equal(v.feeCents, 101);
  // off again: the price is the price
  await w.engine.updateMerchant(w.reg.merchant.id, { settings: {} });
  const plain = await w.engine.createSession(w.reg.apiKey, { amount_cents: 10_000, reference: "fee-2" }, "fee-payer-0002");
  assert.equal(plain.amount_cents, 10_000);
  assert.equal(plain.fee_cents, undefined);
});

test("payment links: each visit its own checkout; an invoice reopens one checkout until it's paid; visitors are paced", async () => {
  const w = await world();
  const id = w.reg.merchant.id;
  await assert.rejects(w.engine.createLink(id, { amountCents: 50, label: "Tiny" }), /from 100/);
  await assert.rejects(w.engine.createLink(id, { amountCents: 2_500, label: "  " }), /name/);
  const link = await w.engine.createLink(id, { amountCents: 2_500, label: "Studio tote bag" });
  const a = await w.engine.openLink(link.id, "1.1.1.1");
  const b = await w.engine.openLink(link.id, "1.1.1.2");
  assert.notEqual(a.checkout_url, b.checkout_url, "a reusable link makes a checkout per visit");
  const va = await w.engine.checkout(a.checkout_url.split("#")[1] as string);
  assert.equal(va.amountCents, 2_500);
  assert.equal(va.reference, "Studio tote bag");

  const inv = await w.engine.createLink(id, { amountCents: 120_000, label: "Invoice 2026-014", reference: "inv-2026-014", once: true });
  const first = await w.engine.openLink(inv.id, "2.2.2.2");
  assert.equal((await w.engine.openLink(inv.id, "2.2.2.3")).checkout_url, first.checkout_url, "an invoice reopens its checkout");
  w.advance(3 * 3600_000);
  const later = await w.engine.openLink(inv.id, "2.2.2.4");
  assert.notEqual(later.checkout_url, first.checkout_url, "once it runs out, a fresh one");

  // turned off, unknown, or opened too often from one address
  await w.engine.setLinkActive(id, link.id, false);
  await assert.rejects(w.engine.openLink(link.id, "1.1.1.1"), /no longer active/);
  await assert.rejects(w.engine.openLink("plink_doesnotexist", "1.1.1.1"), /doesn't exist/);
  await w.engine.setLinkActive(id, link.id, true);
  const tries = await Promise.allSettled(Array.from({ length: 15 }, () => w.engine.openLink(link.id, "9.9.9.9")));
  assert.equal(tries.filter((t) => t.status === "fulfilled").length, 10);
  assert.ok(!("open" in ((await w.engine.links(id)).find((l) => l.id === inv.id) as object)), "an invoice's checkout token is never listed");
});

test("a link where the customer chooses: only amounts between the lowest and highest open a checkout", async () => {
  const w = await world();
  const id = w.reg.merchant.id;
  await assert.rejects(w.engine.createLink(id, { label: "Tips", custom: { minCents: 500, maxCents: 100 } }), /at least the lowest/);
  await assert.rejects(w.engine.createLink(id, { label: "Tips", custom: { minCents: 100, maxCents: 500 }, amountCents: 900 }), /between the lowest and highest/);
  await assert.rejects(w.engine.createLink(id, { label: "Tips", once: true, custom: { minCents: 100, maxCents: 500 } }), /set amount/);
  const tips = await w.engine.createLink(id, { label: "Support the studio", custom: { minCents: 300, maxCents: 50_000 }, amountCents: 1_000 });
  assert.deepEqual(await w.engine.linkInfo(tips.id), { label: "Support the studio", merchantName: "Northwind Audio", merchantDomain: "northwind.example", feeAdded: false, amountCents: 1_000, custom: { minCents: 300, maxCents: 50_000 } });
  await assert.rejects(w.engine.openLink(tips.id, "1.1.1.1"), /choose an amount/);
  await assert.rejects(w.engine.openLink(tips.id, "1.1.1.1", 299), /from \$3 to \$500/);
  await assert.rejects(w.engine.openLink(tips.id, "1.1.1.1", 50_001), /from \$3 to \$500/);
  await assert.rejects(w.engine.openLink(tips.id, "1.1.1.1", 12.5 as number), /from \$3/);
  assert.equal((await w.engine.createLink(id, { label: "Café <crème> 🎉", amountCents: 500 })).reference, "Cafe creme", "a name with other characters still makes a reference");
  const r = await w.engine.openLink(tips.id, "1.1.1.1", 2_550);
  assert.equal((await w.engine.checkout(r.checkout_url.split("#")[1] as string)).amountCents, 2_550, "the checkout is for the amount chosen");
});

test("an invoice with lines totals them; links can end on a date", async () => {
  const w = await world();
  const id = w.reg.merchant.id;
  await assert.rejects(w.engine.createLink(id, { label: "Shop", items: [{ label: "Cable", quantity: 1, unitCents: 500 }] }), /only an invoice has lines/);
  await assert.rejects(w.engine.createLink(id, { label: "Order", once: true, items: [{ label: " ", quantity: 1, unitCents: 500 }] }), /description/);
  await assert.rejects(w.engine.createLink(id, { label: "Order", once: true, items: [{ label: "Cable", quantity: 0, unitCents: 500 }] }), /quantity/);
  const inv = await w.engine.createLink(id, { label: "Order 77", once: true, amountCents: 1, items: [{ label: "Headphones", quantity: 2, unitCents: 12_000 }, { label: "Cable", quantity: 3, unitCents: 450 }] });
  assert.equal(inv.amountCents, 25_350, "the total is the lines, whatever amount was sent");
  const r = await w.engine.openLink(inv.id, "2.2.2.2");
  assert.equal((await w.engine.checkout(r.checkout_url.split("#")[1] as string)).amountCents, 25_350);

  await assert.rejects(w.engine.createLink(id, { label: "Past", amountCents: 500, expiresAt: new Date(w.now().getTime() - 1) }), /end date/);
  await assert.rejects(w.engine.createLink(id, { label: "Far", amountCents: 500, expiresAt: new Date(w.now().getTime() + 400 * 86_400_000) }), /end date/);
  const sale = await w.engine.createLink(id, { label: "Weekend sale", amountCents: 500, expiresAt: new Date(w.now().getTime() + 86_400_000) });
  await w.engine.openLink(sale.id, "3.3.3.3");
  w.advance(86_400_000);
  await assert.rejects(w.engine.openLink(sale.id, "3.3.3.4"), /has ended/);
  await assert.rejects(w.engine.linkInfo(sale.id), /has ended/);
});

test("a link with a payment limit never takes more payments than it has, counting ones still being paid", async () => {
  const w = await world();
  const id = w.reg.merchant.id;
  await assert.rejects(w.engine.createLink(id, { label: "Ticket", amountCents: 129_00, once: true, maxPayments: 1 }), /reusable link/);
  await assert.rejects(w.engine.createLink(id, { label: "Ticket", amountCents: 129_00, maxPayments: 501 }), /from 1 to 500/);
  const ticket = await w.engine.createLink(id, { label: "Launch night ticket", amountCents: 12_900, maxPayments: 1 });
  const a = await w.engine.openLink(ticket.id, "4.4.4.1");
  // the only place is being paid for: nobody else can start until it's paid or runs out
  await assert.rejects(w.engine.openLink(ticket.id, "4.4.4.2"), (e: EngineError) => e.code === "RATE_LIMITED" && /being paid for/.test(e.message));
  w.advance(3 * 3600_000);
  const b = await w.engine.openLink(ticket.id, "4.4.4.3");
  assert.notEqual(b.checkout_url, a.checkout_url, "the place is free again once the first checkout ran out");
  const token = b.checkout_url.split("#")[1] as string;
  await w.engine.quote(token, { chain: "tron", token: usdtTron.address, mode: "deposit" });
  await w.engine.ingestDeposit("tron", DEPOSIT_TRON, deposit({ depth: 25, seenAt: w.now() }));
  await w.engine.tick();
  assert.equal((await w.engine.checkout(token)).state, "converting");
  await assert.rejects(w.engine.openLink(ticket.id, "4.4.4.4"), (e: EngineError) => e.code === "SESSION_CLOSED" && /limit/.test(e.message));
  const listed = (await w.engine.links(id)).find((l) => l.id === ticket.id)!;
  assert.equal(listed.paid, 1);
  assert.ok(!("tracked" in listed), "the checkouts it tracks are never listed");
});

/* ---------- wallet mode, end to end ---------- */

test("wallet mode: quote, payment confirms on the real router, merchant notified with a signed webhook", async () => {
  const w = await world({ aged: true });
  const s = await newCheckout(w);
  const q = await w.engine.quote(s.client_token, { chain: "arbitrum", token: NATIVE, mode: "wallet" });
  assert.equal(q.state, "awaiting_payment");
  assert.equal(q.quote?.payAmount, "43215000000000000", "$129 of ETH at $3,000 plus a 0.5% buffer");

  await w.engine.ingestRouterEvent(routerEvent(s.id, { depth: 10 }));
  await w.engine.tick();
  let v = (await w.engine.checkout(s.client_token));
  assert.equal(v.state, "confirming");
  assert.deepEqual([v.progress?.have, v.progress?.need], [10, CHAINS.arbitrum.confirmations]);

  await w.engine.ingestRouterEvent(routerEvent(s.id, { depth: 300 }));
  await w.engine.tick();
  v = (await w.engine.checkout(s.client_token));
  assert.equal(v.state, "settled");
  assert.equal(v.payment?.txHash, "0xpay1");

  assert.deepEqual(w.sent.map((h) => JSON.parse(h.body).type), ["checkout.session.payment_detected", "checkout.session.completed"]);
  const hook = w.sent[1]!;
  const verified = verifyWebhook(w.reg.webhookSecret ? [w.reg.webhookSecret] : [], hook.headers["recievr-signature"]!, hook.body, Math.floor(w.now().getTime() / 1000));
  assert.ok(verified.ok, "the merchant can verify the signature");
  assert.equal(JSON.parse(hook.body).type, "checkout.session.completed");

  await w.engine.tick();
  assert.equal(w.sent.length, 2, "another tick sends nothing new");
});

test("wallet mode: a look-alike event from another contract never settles", async () => {
  const w = await world({ aged: true });
  const s = await newCheckout(w);
  await w.engine.quote(s.client_token, { chain: "arbitrum", token: NATIVE, mode: "wallet" });
  await w.engine.ingestRouterEvent(routerEvent(s.id, { emitter: "0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0", depth: 999 }));
  await w.engine.ingestRouterEvent(routerEvent(s.id, { txHash: "0xrev", depth: 999, succeeded: false }));
  await w.engine.tick();
  assert.equal((await w.engine.checkout(s.client_token)).state, "awaiting_payment");
  assert.equal(w.sent.length, 0);
});

test("wallet mode: paying twice raises a refund for the second payment", async () => {
  const w = await world({ aged: true });
  const s = await newCheckout(w);
  await w.engine.quote(s.client_token, { chain: "arbitrum", token: NATIVE, mode: "wallet" });
  await w.engine.ingestRouterEvent(routerEvent(s.id, { depth: 400 }));
  await w.engine.ingestRouterEvent(routerEvent(s.id, { txHash: "0xpay2", depth: 300 }));
  await w.engine.tick();
  const types = w.sent.map((h) => JSON.parse(h.body).type).sort();
  assert.deepEqual(types, ["checkout.session.completed", "checkout.session.refund_due"]);
});

/* ---------- deposit mode, end to end ---------- */

test("deposit mode: USDT on Tron arrives, is converted, forwarded to the merchant and confirmed on chain", async () => {
  const w = await world();
  const s = await newCheckout(w);
  const q = await w.engine.quote(s.client_token, { chain: "tron", token: usdtTron.address, mode: "deposit" });
  assert.equal(q.quote?.depositAddress, DEPOSIT_TRON);
  assert.equal(q.quote?.payAmount, "129000000", "stablecoins are quoted at face value in deposit mode");

  await w.engine.ingestDeposit("tron", DEPOSIT_TRON, deposit({ depth: 5 }));
  await w.engine.tick();
  assert.equal((await w.engine.checkout(s.client_token)).state, "confirming");
  assert.deepEqual((await w.engine.checkout(s.client_token)).progress?.have, 5);

  await w.engine.ingestDeposit("tron", DEPOSIT_TRON, deposit({ depth: 25 }));
  await w.engine.tick();
  assert.equal((await w.engine.checkout(s.client_token)).state, "converting");
  assert.deepEqual(w.signerCalls, [`convert:convert:${s.id}:129000000`]);

  // a conversion result for a transaction we didn't send is ignored
  assert.equal(await w.engine.ingestConversionResult(s.id, { txHash: "0xother", outAmount: 999_000_000n, depth: 999, canonical: true, succeeded: true }), false);
  await w.engine.ingestConversionResult(s.id, { txHash: "0xconv1", outAmount: 128_950_000n, depth: 300, canonical: true, succeeded: true });
  await w.engine.tick();
  assert.equal((await w.engine.checkout(s.client_token)).state, "forwarding");
  // The merchant registered moments ago: a new payout address is locked for 24 hours.
  assert.equal(w.signerCalls.length, 1, "nothing is forwarded to a freshly added address");
  assert.ok((await w.engine.session(s.id))!.notes.includes("forward waiting: ADDRESS_LOCKED"));
  w.advance(25 * 3600_000);
  await w.engine.tick();
  assert.match(w.signerCalls[1] as string, new RegExp(`^forward:forward:fwd_\\d+:${MERCHANT_ADDR}:127660500$`));

  // the merchant gets paid only when the chain shows our own transfer at depth
  await w.engine.ingestForwardTransfer(s.id, { chain: "arbitrum", txHash: "0xfwd1", logIndex: 0, token: usdcArb.address, from: HOT_ARB, to: MERCHANT_ADDR, amount: 128_305_250n, depth: 10, canonical: true, succeeded: true });
  await w.engine.tick();
  assert.equal((await w.engine.checkout(s.client_token)).state, "forwarding");
  await w.engine.ingestForwardTransfer(s.id, { chain: "arbitrum", txHash: "0xfwd1", logIndex: 0, token: usdcArb.address, from: HOT_ARB, to: MERCHANT_ADDR, amount: 128_305_250n, depth: 300, canonical: true, succeeded: true });
  await w.engine.tick();
  assert.equal((await w.engine.checkout(s.client_token)).state, "settled");

  const types = w.sent.map((h) => JSON.parse(h.body).type);
  assert.deepEqual(types, ["checkout.session.payment_detected", "checkout.session.completed", "payout.settled"]);
  const states = (await w.engine.session(s.id))!.history.map((h) => h.state);
  assert.deepEqual(states, ["open", "awaiting_payment", "confirming", "paid", "converting", "forwarding", "settled"]);
});

test("deposit mode: a fake deposit, a fake token and a poisoning transfer never move the session", async () => {
  const w = await world();
  const s = await newCheckout(w);
  await w.engine.quote(s.client_token, { chain: "tron", token: usdtTron.address, mode: "deposit" });
  await w.engine.ingestDeposit("tron", DEPOSIT_TRON, deposit({ txHash: "fail", depth: 99, succeeded: false }));
  await w.engine.ingestDeposit("tron", DEPOSIT_TRON, deposit({ txHash: "fake", depth: 99, token: "TXLAQ63Xg1NAzckPwKHvzw7CSEmLMEqcdj" }));
  await w.engine.ingestDeposit("tron", DEPOSIT_TRON, deposit({ txHash: "poison", depth: 99, senders: ["TPxHkzzzzzzzzzzzzzzzzzzzzzzzzzkkv9"] }));
  await w.engine.tick();
  const sess = (await w.engine.session(s.id))!;
  assert.equal(sess.state, "awaiting_payment");
  assert.equal(w.signerCalls.length, 0, "no funds were moved");
  assert.ok(sess.notes.some((n) => n.includes("failed")));
  assert.ok(sess.notes.some((n) => n.includes("unsupported token")));
  assert.ok(sess.notes.some((n) => n.includes("lookalike_sender")));
});

test("deposit mode: funds from a flagged sender are held and the merchant is told", async () => {
  const w = await world({ flagged: ["TJCnKsPa7y5okkXvQAidZBzqx3QyQ6sxMW"] });
  const s = await newCheckout(w);
  await w.engine.quote(s.client_token, { chain: "tron", token: usdtTron.address, mode: "deposit" });
  await w.engine.ingestDeposit("tron", DEPOSIT_TRON, deposit({ depth: 30 }));
  await w.engine.tick();
  assert.equal((await w.engine.checkout(s.client_token)).state, "held");
  assert.equal(JSON.parse(w.sent[0]!.body).type, "checkout.session.held");
  assert.equal(w.signerCalls.length, 0);
});

test("deposit mode: a payment that arrives after expiry is still honoured", async () => {
  const w = await world();
  const s = await newCheckout(w);
  await w.engine.quote(s.client_token, { chain: "tron", token: usdtTron.address, mode: "deposit" });
  w.advance(2 * 3600_000);
  await w.engine.tick();
  assert.equal((await w.engine.checkout(s.client_token)).state, "expired");
  await w.engine.ingestDeposit("tron", DEPOSIT_TRON, deposit({ depth: 30, seenAt: w.now() }));
  await w.engine.tick();
  assert.equal((await w.engine.checkout(s.client_token)).state, "converting");
});

test("deposit mode: the signer refusing repeatedly stops the pipeline for a person to review", async () => {
  const w = await world({ signerFails: true });
  const s = await newCheckout(w);
  await w.engine.quote(s.client_token, { chain: "tron", token: usdtTron.address, mode: "deposit" });
  await w.engine.ingestDeposit("tron", DEPOSIT_TRON, deposit({ depth: 30 }));
  for (let i = 0; i < 6; i++) await w.engine.tick();
  assert.equal((await w.engine.session(s.id))!.state, "failed");
});

test("deposit mode: the signer waiting for a person's approval never fails the checkout", async () => {
  const w = await world({ signerFails: "pending" });
  const s = await newCheckout(w);
  await w.engine.quote(s.client_token, { chain: "tron", token: usdtTron.address, mode: "deposit" });
  await w.engine.ingestDeposit("tron", DEPOSIT_TRON, deposit({ depth: 30 }));
  for (let i = 0; i < 12; i++) await w.engine.tick();
  const after = (await w.engine.session(s.id))!;
  assert.notEqual(after.state, "failed");
  assert.ok(after.notes.some((n) => n.includes("a person must approve")), "the reason is on record");
  assert.equal(after.notes.filter((n) => n.includes("a person must approve")).length, 1, "noted once, not every tick");
});

test("quotes are refused for unsupported combinations with a plain reason", async () => {
  const w = await world();
  const s = await newCheckout(w);
  await assert.rejects(w.engine.quote(s.client_token, { chain: "tron", token: usdtTron.address, mode: "wallet" }), /connected wallet/);
  await assert.rejects(w.engine.quote(s.client_token, { chain: "arbitrum", token: "0x1111111111111111111111111111111111111111", mode: "deposit" }), /couldn't find/);
  await assert.rejects(w.engine.quote(s.client_token, { chain: "bitcoin", token: NATIVE, mode: "deposit" }), /isn't available/);
  void ethArb;
});

/* ---------- webhook delivery safety ---------- */

test("webhooks are never sent to a host that resolves to a private address", async () => {
  const w = await world({ privateWebhookIp: true, aged: true });
  const s = await newCheckout(w);
  await w.engine.quote(s.client_token, { chain: "arbitrum", token: NATIVE, mode: "wallet" });
  await w.engine.ingestRouterEvent(routerEvent(s.id, { depth: 300 }));
  await w.engine.tick();
  assert.equal(w.sent.length, 0);
  const log = (await w.engine.webhookLog(w.reg.merchant.id));
  assert.equal(log[0]?.status, "pending");
  assert.match(log[0]?.lastError ?? "", /private/);
});

test("failed webhooks retry with back-off and give up after about three days", async () => {
  const w = await world({ webhookStatus: 500, aged: true });
  const s = await newCheckout(w);
  await w.engine.quote(s.client_token, { chain: "arbitrum", token: NATIVE, mode: "wallet" });
  await w.engine.ingestRouterEvent(routerEvent(s.id, { depth: 300 }));
  await w.engine.tick();
  assert.equal(w.sent.length, 1);
  await w.engine.tick();
  assert.equal(w.sent.length, 1, "not retried before its time");
  for (let i = 0; i < 12; i++) {
    w.advance(25 * 3600_000);
    await w.engine.tick();
  }
  assert.equal(w.sent.length, 11, "first try plus ten retries");
  assert.equal((await w.engine.webhookLog(w.reg.merchant.id))[0]?.status, "dead");
});

test("short payments: the allowance is the smaller of $1 and 2% of the price", () => {
  const cfg = { toleranceCents: 100, toleranceBps: 200 };
  assert.equal(toleranceFor(12_900, cfg), 100, "a $129 order may arrive up to $1 short");
  assert.equal(toleranceFor(2_000, cfg), 40, "a $20 order only 40 cents short");
  assert.equal(toleranceFor(200, cfg), 4, "a $2 order can't be half paid");
});

test("deposit mode: the merchant hears as soon as a payment is seen, once", async () => {
  const w = await world();
  const s = await newCheckout(w);
  await w.engine.quote(s.client_token, { chain: "tron", token: usdtTron.address, mode: "deposit" });
  await w.engine.ingestDeposit("tron", DEPOSIT_TRON, deposit({ depth: 1 }));
  await w.engine.tick();
  await w.engine.ingestDeposit("tron", DEPOSIT_TRON, deposit({ depth: 3 }));
  await w.engine.tick();
  const seen = w.sent.map((h) => JSON.parse(h.body)).filter((e) => e.type === "checkout.session.payment_detected");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].data.confirmations_needed, (await w.engine.checkout(s.client_token)).progress?.need);
});

test("deposit mode: a short payment tells the merchant what is missing, and a top-up to the same address completes it", async () => {
  const w = await world();
  const s = await newCheckout(w); // $129.00
  await w.engine.quote(s.client_token, { chain: "tron", token: usdtTron.address, mode: "deposit" });
  // $1.50 short: more than the $1 allowance
  await w.engine.ingestDeposit("tron", DEPOSIT_TRON, deposit({ amount: 127_500_000n, depth: 30 }));
  await w.engine.tick();
  w.advance(2 * 3600_000);
  await w.engine.tick();
  const view = await w.engine.checkout(s.client_token);
  assert.equal(view.state, "underpaid");
  assert.deepEqual(view.short, { receivedCents: 12_750, missingCents: 150 });
  const short = w.sent.map((h) => JSON.parse(h.body)).find((e) => e.type === "checkout.session.underpaid");
  assert.deepEqual([short.data.amount_cents, short.data.received_cents, short.data.shortfall_cents], [12_900, 12_750, 150]);
  assert.equal(w.signerCalls.length, 0, "nothing is converted while the payment is short");

  await w.engine.ingestDeposit("tron", DEPOSIT_TRON, deposit({ txHash: "trx2", amount: 1_500_000n, depth: 30, seenAt: w.now() }));
  await w.engine.tick();
  const after = await w.engine.checkout(s.client_token);
  assert.equal(after.state, "converting");
  assert.equal(after.short, undefined);
  const done = w.sent.map((h) => JSON.parse(h.body)).find((e) => e.type === "checkout.session.completed");
  assert.equal(done.data.received_cents, 12_900);
});

test("deposit mode: a little short within the allowance counts as paid; extra is reported", async () => {
  const w = await world();
  const s = await newCheckout(w);
  await w.engine.quote(s.client_token, { chain: "tron", token: usdtTron.address, mode: "deposit" });
  await w.engine.ingestDeposit("tron", DEPOSIT_TRON, deposit({ amount: 128_200_000n, depth: 30 }));
  await w.engine.tick();
  assert.equal((await w.engine.checkout(s.client_token)).state, "converting", "80 cents short is fine");

  const w2 = await world();
  const s2 = await newCheckout(w2);
  await w2.engine.quote(s2.client_token, { chain: "tron", token: usdtTron.address, mode: "deposit" });
  await w2.engine.ingestDeposit("tron", DEPOSIT_TRON, deposit({ amount: 131_000_000n, depth: 30 }));
  await w2.engine.tick();
  const done = w2.sent.map((h) => JSON.parse(h.body)).find((e) => e.type === "checkout.session.completed");
  assert.equal(done.data.overpaid_cents, 200);
});

test("a deposit address belongs to one checkout, ever: a repeated address is refused", async () => {
  const w = await world(); // the test allocator always returns the same address
  const a = await newCheckout(w);
  await w.engine.quote(a.client_token, { chain: "tron", token: usdtTron.address, mode: "deposit" });
  // switching coin on the same network inside the same checkout keeps its own address
  const again = await w.engine.quote(a.client_token, { chain: "tron", token: usdtTron.address, mode: "deposit" });
  assert.equal(again.quote?.depositAddress, DEPOSIT_TRON);
  const b = await newCheckout(w);
  await assert.rejects(w.engine.quote(b.client_token, { chain: "tron", token: usdtTron.address, mode: "deposit" }), (e: EngineError) => e.code === "BUSY");
});

test("the address expires with its checkout, is watched 7 more days for late payments, then retired", async () => {
  const w = await world();
  const s = await newCheckout(w);
  const q = await w.engine.quote(s.client_token, { chain: "tron", token: usdtTron.address, mode: "deposit" });
  assert.equal(q.quote?.addressExpiresAt, q.expiresAt, "the address is offered only while the checkout is open");
  const key = (await w.engine.session(s.id))!.depositKey!;
  assert.deepEqual(await w.engine.watchedDepositKeys(), [key]);

  w.advance(2 * 3600_000);
  await w.engine.tick();
  assert.equal((await w.engine.checkout(s.client_token)).state, "expired");
  assert.deepEqual(await w.engine.watchedDepositKeys(), [key], "still watched: a payment may be on its way");

  w.advance(6 * 86_400_000);
  assert.deepEqual(await w.engine.watchedDepositKeys(), [key]);
  w.advance(2 * 86_400_000);
  assert.deepEqual(await w.engine.watchedDepositKeys(), [], "retired after the late-payment window");
});

test("an address is only given out where a watcher reads deposits, so no payment arrives unseen", async () => {
  const w = await world();
  const s = await newCheckout(w);
  // Bitcoin, Solana and Litecoin are listed, but nothing here watches them: no address, whatever the client asks for.
  for (const [chain, token] of [["bitcoin", NATIVE], ["solana", NATIVE], ["litecoin", NATIVE], ["base", "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"]] as [ChainId, string][]) {
    await assert.rejects(w.engine.quote(s.client_token, { chain, token, mode: "deposit" }), (e: EngineError) => e.code === "QUOTE_REFUSED" && /isn't available right now/.test(e.message), chain);
  }
  // A watched network's own coin has no watcher yet (it sends no token log), so it is never quoted to an address.
  await assert.rejects(w.engine.quote(s.client_token, { chain: "arbitrum", token: NATIVE, mode: "deposit" }), (e: EngineError) => e.code === "QUOTE_REFUSED" && /Pick a dollar coin/.test(e.message));
  const view = await w.engine.quote(s.client_token, { chain: "tron", token: usdtTron.address, mode: "deposit" });
  assert.ok(view.quote?.depositAddress, "a watched token still gets its address");
});

test("an engine told nothing about watchers gives out no addresses at all", async () => {
  const w = await world();
  const bare = new RecievrEngine((w.engine as unknown as { ports: never }).ports, { pepper: "p".repeat(40), checkoutBase: "https://checkout.recievr.test", routers: {}, hotWallets: { tron: HOT_TRON } }, (w.engine as unknown as { store: never }).store);
  const s = await newCheckout({ ...w, engine: bare });
  await assert.rejects(bare.quote(s.client_token, { chain: "tron", token: usdtTron.address, mode: "deposit" }), /isn't available right now/);
});

test("only the allowed networks can be paid on", async () => {
  const w = await world();
  const s = await newCheckout(w);
  for (const chain of ["unichain", "dogecoin"] as ChainId[]) {
    await assert.rejects(w.engine.quote(s.client_token, { chain, token: NATIVE, mode: "deposit" }), (e: EngineError) => e.code === "QUOTE_REFUSED" && /isn't available/.test(e.message));
  }
});

test("a payment that disappears while confirming sends the checkout back to waiting, and it still expires", async () => {
  const w = await world();
  const s = await newCheckout(w);
  await w.engine.quote(s.client_token, { chain: "tron", token: usdtTron.address, mode: "deposit" });
  await w.engine.ingestDeposit("tron", DEPOSIT_TRON, deposit({ depth: 3 }));
  await w.engine.tick();
  assert.equal((await w.engine.checkout(s.client_token)).state, "confirming");
  // The block holding it falls off the chain.
  await w.engine.ingestDeposit("tron", DEPOSIT_TRON, deposit({ depth: 0, canonical: false }));
  await w.engine.tick();
  assert.equal((await w.engine.checkout(s.client_token)).state, "awaiting_payment", "no longer shown as confirming");
  w.advance(2 * 3600_000);
  await w.engine.tick();
  assert.equal((await w.engine.checkout(s.client_token)).state, "expired", "closes when its window ends, instead of staying open forever");
  const types = w.sent.map((h) => JSON.parse(h.body).type);
  assert.deepEqual(types, ["checkout.session.payment_detected", "checkout.session.expired"]);
});

test("a checkout where nobody picked a coin still tells the merchant it expired", async () => {
  const w = await world();
  const s = await newCheckout(w);
  w.advance(2 * 3600_000);
  await w.engine.tick();
  assert.equal((await w.engine.checkout(s.client_token)).state, "expired");
  assert.deepEqual(w.sent.map((h) => JSON.parse(h.body).type), ["checkout.session.expired"]);
});

/* ---------- webhook settings ---------- */

test("webhook settings: turned-off types are skipped but can be sent by hand; a new secret overlaps the old for a day", async () => {
  const w = await world();
  const id = w.reg.merchant.id;
  await assert.rejects(w.engine.setWebhookEvents(id, []), /at least one/);
  await assert.rejects(w.engine.setWebhookEvents(id, ["checkout.session.completed", "nope"]), /unknown/);
  const m = await w.engine.setWebhookEvents(id, ["checkout.session.completed"]);
  assert.deepEqual(m.webhookEvents, ["checkout.session.completed"]);
  await w.engine.issueRestrictedKey(id, { label: "x", scopes: ["sessions:read"] });
  await w.engine.tick();
  assert.equal(w.sent.length, 0, "a key event is off, so nothing is sent");
  const skipped = (await w.engine.webhookDeliveries(id))[0]!;
  assert.equal(skipped.status, "skipped");
  await w.engine.redeliver(id, skipped.id);
  await w.engine.tick();
  assert.equal(w.sent.length, 1, "sent again by hand goes even when turned off");

  const old = w.reg.webhookSecret;
  const fresh = await w.engine.rotateWebhookSecret(id);
  await w.engine.redeliver(id, skipped.id);
  await w.engine.tick();
  const h = w.sent[1]!;
  const now = Math.floor(w.now().getTime() / 1000);
  assert.ok(verifyWebhook([old], h.headers["recievr-signature"]!, h.body, now).ok, "a server still on the old secret accepts it");
  assert.ok(verifyWebhook([fresh], h.headers["recievr-signature"]!, h.body, now).ok, "and so does one on the new secret");
  w.advance(25 * 3_600_000);
  await w.engine.redeliver(id, skipped.id);
  await w.engine.tick();
  const later = w.sent[2]!;
  const t2 = Math.floor(w.now().getTime() / 1000);
  assert.equal(verifyWebhook([old], later.headers["recievr-signature"]!, later.body, t2).ok, false, "after a day only the new secret signs");
  assert.ok(verifyWebhook([fresh], later.headers["recievr-signature"]!, later.body, t2).ok);

  assert.equal((await w.engine.setWebhookEvents(id, [...SUBSCRIBABLE_EVENTS])).webhookEvents, undefined, "every type ticked is the same as all");
});

test("sample events: one of each type, marked as samples, refused on the live server", async () => {
  const w = await world();
  const r = await w.engine.sendSampleWebhook(w.reg.merchant.id, "checkout.session.completed");
  assert.equal(r.delivered, true);
  const body = JSON.parse(w.sent[0]!.body);
  assert.equal(body.type, "checkout.session.completed");
  assert.equal(body.data.sample, true);
  assert.match(body.data.session_id, /^sample_/);
  assert.ok(verifyWebhook([w.reg.webhookSecret], w.sent[0]!.headers["recievr-signature"]!, w.sent[0]!.body, Math.floor(w.now().getTime() / 1000)).ok);
  assert.equal((await w.engine.webhookDeliveries(w.reg.merchant.id))[0]!.sample, true);
  await assert.rejects(w.engine.sendSampleWebhook(w.reg.merchant.id, "webhook.test"), /unknown/);
});

/* ---------- refunds and customers ---------- */

test("refund links: the customer gives their own address once; a wrong, used, cancelled or old link gets nowhere", async () => {
  const w = await world({ aged: true });
  const s = await w.engine.createSession(w.reg.apiKey, { amount_cents: 12_900, reference: "Order 77" }, "idem-refund-ask");
  const id = w.reg.merchant.id;
  await w.engine.quote(s.client_token, { chain: "arbitrum", token: NATIVE, mode: "wallet" });
  await w.engine.ingestRouterEvent(routerEvent(s.id, { depth: 300 }));
  await w.engine.tick();
  const r = await w.engine.startRefund(id, s.id, { amountCents: 2_000 });
  assert.equal(r.status, "asking");
  assert.equal(r.to, "");
  const token = refundToken(s.id, r) as string;
  assert.match(token, /^sess_.+\.rfdt_.+\.[A-Za-z0-9_-]{32}$/);
  // counted against what's left, so the same money can't be asked for twice
  await assert.rejects(w.engine.startRefund(id, s.id, { amountCents: 11_000 }), /up to/);
  const page = await w.engine.refundAsk(token, "1.2.3.4");
  assert.deepEqual({ ...page, expiresAt: undefined }, { merchantName: w.reg.merchant.name, amountCents: 2_000, symbol: "USDC", chain: "arbitrum", chainName: "Arbitrum", expiresAt: undefined });
  assert.doesNotMatch(JSON.stringify(page), /Order 77|sess_/, "nothing about the order beyond the refund");
  // a guessed or altered secret is refused the same way as a missing refund
  await assert.rejects(w.engine.refundAsk(token.slice(0, -1) + (token.endsWith("A") ? "B" : "A"), "1.2.3.4"), /no such refund/);
  await assert.rejects(w.engine.refundAsk("sess_nothere000.rfd_nothere000." + "a".repeat(32), "1.2.3.4"), /no such refund/);
  await assert.rejects(w.engine.refundAnswer(token, "1.2.3.4", "TJCnKsPa7y5okkXvQAidZBzqx3QyQ6sxMW"), /isn't a Arbitrum/);
  const customer = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
  assert.equal((await w.engine.refundAnswer(token, "1.2.3.4", customer)).to, customer.toLowerCase());
  const after = (await w.engine.sessionFor(id, s.id))!.refunds![0]!;
  assert.equal(after.status, "waiting", "now the business sends it, as with a typed address");
  assert.equal(after.to, customer.toLowerCase());
  await assert.rejects(w.engine.refundAnswer(token, "1.2.3.4", "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"), /already been used/, "an answer can't be changed through the link");
  // cancelled and expired links
  const c = await w.engine.startRefund(id, s.id, { amountCents: 500 });
  await w.engine.cancelRefund(id, s.id, c.id);
  await assert.rejects(w.engine.refundAsk(refundToken(s.id, c) as string, "1.2.3.4"), /cancelled/);
  const old = await w.engine.startRefund(id, s.id, { amountCents: 500 });
  w.advance(31 * 86_400_000);
  await assert.rejects(w.engine.refundAsk(refundToken(s.id, old) as string, "5.6.7.8"), /ended/);
  // too many tries on one link are slowed down
  const busy = await w.engine.startRefund(id, s.id, { amountCents: 100 });
  const bt = refundToken(s.id, busy) as string;
  let limited = false;
  for (let i = 0; i < 15 && !limited; i++) await w.engine.refundAsk(bt, `9.9.9.${i}`).catch((e) => (limited = /too many/.test(String(e))));
  assert.ok(limited, "rate limited per link");
});

test("refunds: the business sends from its wallet, and a refund counts only once the network shows it in full", async () => {
  const txs = new Map<string, (import("@recievr/core").DepositTransfer & { to: string })[]>();
  const w = await world({ aged: true, txs });
  const s = await w.engine.createSession(w.reg.apiKey, { amount_cents: 12_900, reference: "Order 1042", customer: { id: "cus_42", email: "Ada@Example.com ", name: "Ada" } }, "idem-refund-1");
  const id = w.reg.merchant.id;
  await assert.rejects(w.engine.startRefund(id, s.id, { amountCents: 100, to: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" }), /only a paid payment/);
  await w.engine.quote(s.client_token, { chain: "arbitrum", token: NATIVE, mode: "wallet" });
  await w.engine.ingestRouterEvent(routerEvent(s.id, { depth: 300 }));
  await w.engine.tick();
  const paid = (await w.engine.sessionFor(id, s.id))!;
  assert.equal(paid.state, "settled");
  assert.deepEqual(paid.customer, { id: "cus_42", email: "ada@example.com", name: "Ada" });
  const customer = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
  await assert.rejects(w.engine.startRefund(id, s.id, { amountCents: 12_901, to: customer }), /up to/);
  await assert.rejects(w.engine.startRefund(id, s.id, { amountCents: 100, to: "TJCnKsPa7y5okkXvQAidZBzqx3QyQ6sxMW" }), /isn't a Arbitrum|isn't a/);
  await assert.rejects(w.engine.startRefund("mer_other", s.id, { amountCents: 100, to: customer }), /no such payment/);
  const r = await w.engine.startRefund(id, s.id, { amountCents: 2_000, to: customer });
  assert.equal(r.units, 20_000_000n, "$20 of a 6-decimal dollar coin");
  assert.equal(r.symbol, "USDC");
  const hash = "0x" + "ab".repeat(32);
  const send = (over: Partial<import("@recievr/core").DepositTransfer & { to: string }> = {}) => txs.set(`arbitrum:${hash}`, [{ txHash: hash, logIndex: 0, token: usdcArb.address, amount: 20_000_000n, senders: [MERCHANT_ADDR], depth: 300, canonical: true, succeeded: true, seenAt: w.now(), to: customer.toLowerCase(), ...over }]);
  assert.equal((await w.engine.confirmRefund(id, s.id, r.id, hash)).status, "not_found");
  send({ token: "0x" + "9".repeat(40) });
  assert.equal((await w.engine.confirmRefund(id, s.id, r.id, hash)).status, "wrong", "wrong coin");
  send({ amount: 19_999_999n });
  assert.equal((await w.engine.confirmRefund(id, s.id, r.id, hash)).status, "wrong", "too little");
  send({ succeeded: false });
  assert.equal((await w.engine.confirmRefund(id, s.id, r.id, hash)).status, "wrong", "a failed transfer doesn't count");
  send({ depth: 2 });
  assert.equal((await w.engine.confirmRefund(id, s.id, r.id, hash)).status, "not_final");
  send();
  const before = w.sent.length;
  assert.equal((await w.engine.confirmRefund(id, s.id, r.id, hash)).status, "confirmed");
  await w.engine.tick();
  const hook = JSON.parse(w.sent[before]!.body);
  assert.equal(hook.type, "checkout.session.refunded");
  assert.deepEqual([hook.data.refund_cents, hook.data.refunded_cents, hook.data.tx_hash], [2_000, 2_000, hash]);
  const again = await w.engine.startRefund(id, s.id, { amountCents: 1_000, to: customer });
  assert.equal((await w.engine.confirmRefund(id, s.id, again.id, hash)).status, "wrong", "one transaction counts for one refund");
  await w.engine.cancelRefund(id, s.id, again.id);
  await assert.rejects(w.engine.startRefund(id, s.id, { amountCents: 10_901, to: customer }), /up to/, "what's left is the price less refunds already sent");
  await assert.rejects(w.engine.createSession(w.reg.apiKey, { amount_cents: 500, reference: "x-1", customer: { email: "nope" } }, "idem-refund-2"), /email/);
});
