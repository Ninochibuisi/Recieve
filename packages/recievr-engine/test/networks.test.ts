/**
 * Getting paid on every network, and payments sent on the wrong one. The rule under test: money is paid out on the
 * network it arrives on, to an address the business set there, and nothing is offered or matched beyond that.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { NATIVE, findVerified, settlementAsset, toChecksumAddress, type ChainId } from "@recievr/core";
import { MemoryStore } from "../src/index.js";
import { HOT_ARB, MERCHANT_ADDR, deposit, newCheckout, routerEvent, usdcArb, world } from "./helpers.js";

const ADDR = "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc";
const PAYER = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const OTHER = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
const usdcBase = settlementAsset("base", "USDC");
const usdtBsc = settlementAsset("bsc", "USDT");
const HOUR = 3_600_000;
const tx = (c: string) => `0x${c.repeat(64)}`;

type Opts = Parameters<typeof world>[0] & { payouts?: ChainId[]; key?: (c: ChainId, i: number) => string | null };
async function shop(o: Opts = {}) {
  let n = 0;
  const { payouts = ["base", "bsc"], key, ...rest } = o;
  const w = await world({
    aged: true,
    allocate: () => (n++ === 0 ? ADDR : `0x${String(n).padStart(40, "7")}`),
    payoutsPerNetwork: { hot: { base: HOT_ARB, bsc: HOT_ARB }, addressAt: key ?? (() => ADDR) },
    ...rest,
  });
  if (payouts.length) await w.engine.setNetworkPayouts(w.reg.merchant.id, payouts, MERCHANT_ADDR);
  w.advance(25 * HOUR);
  return w;
}
type W = Awaited<ReturnType<typeof shop>>;
const onArbitrum = { chain: "arbitrum" as const, token: usdcArb.address, mode: "deposit" as const };
const sent = (w: W, over: Partial<Parameters<typeof deposit>[0]> = {}) => deposit({ txHash: tx("a"), token: usdcBase.address, senders: [PAYER], depth: 500, seenAt: w.now(), ...over });
const events = (w: W) => w.sent.map((h) => JSON.parse(h.body)).map((e) => e.type as string).filter((t) => t.startsWith("checkout") || t.startsWith("payout"));
async function awaiting(w: W) {
  const s = await newCheckout(w);
  await w.engine.quote(s.client_token, onArbitrum);
  return s;
}

test("only networks the business can be paid on are offered: the regression that left payments stuck", async () => {
  const w = await shop({ payouts: [] });
  const s = await newCheckout(w);
  const nets = (await w.engine.checkout(s.client_token)).merchant.networks!;
  assert.ok(nets.includes("arbitrum") && !nets.includes("base") && !nets.includes("bsc"));
  await assert.rejects(w.engine.quote(s.client_token, { chain: "base", token: usdcBase.address, mode: "deposit" }), /doesn't take payments on this network/);

  // Set, but still in its 24-hour hold: not offered yet.
  await w.engine.setNetworkPayouts(w.reg.merchant.id, ["base"], MERCHANT_ADDR);
  assert.ok(!(await w.engine.checkout(s.client_token)).merchant.networks!.includes("base"));
  await assert.rejects(w.engine.quote(s.client_token, { chain: "base", token: usdcBase.address, mode: "deposit" }), /doesn't take payments/);
  w.advance(25 * HOUR);
  const later = await newCheckout(w);
  assert.ok((await w.engine.checkout(later.client_token)).merchant.networks!.includes("base"));

  // Taken off again.
  await w.engine.removeNetworkPayout(w.reg.merchant.id, "base");
  assert.ok(!(await w.engine.checkout(later.client_token)).merchant.networks!.includes("base"));
});

test("a business that once picked only networks it can't be paid on keeps its main one", async () => {
  const w = await shop({ payouts: [] });
  await w.engine.updateMerchant(w.reg.merchant.id, { settings: { networks: ["base"] } });
  const s = await newCheckout(w);
  assert.deepEqual((await w.engine.checkout(s.client_token)).merchant.networks, ["arbitrum"]);
  await w.engine.quote(s.client_token, onArbitrum);
});

test("paid on another network: collected, paid out and refunded there, and the main network is untouched", async () => {
  const w = await shop();
  const s = await newCheckout(w);
  const v = await w.engine.quote(s.client_token, { chain: "base", token: usdcBase.address, mode: "deposit" });
  assert.equal(v.settlement.chain, "base");
  await w.engine.ingestDeposit("base", ADDR, sent(w));
  await w.engine.tick();
  assert.equal(w.collectCalls.length, 1);
  assert.equal(w.collectCalls[0]!.chain, "base");
  assert.equal(w.convertCalls.length, 0, "never asked to swap across networks");
  await w.engine.ingestConversionResult(s.id, { txHash: "0xcollect1", outAmount: 129_000_000n, depth: 500, canonical: true, succeeded: true });
  await w.engine.tick();
  await w.engine.tick();
  const f = w.forwardCalls[0]!;
  assert.deepEqual([f.chain, f.token, f.to, f.merchantAmount], ["base", usdcBase.address, MERCHANT_ADDR, 127_710_000n]);
  await w.engine.ingestForwardTransfer(s.id, { chain: "base", txHash: "0xfwd1", logIndex: 0, token: usdcBase.address, from: HOT_ARB, to: MERCHANT_ADDR, amount: 127_710_000n, depth: 500, canonical: true, succeeded: true });
  await w.engine.tick();
  assert.equal((await w.engine.session(s.id))!.state, "settled");
  assert.equal((await w.engine.startRefund(w.reg.merchant.id, s.id, { amountCents: 100, to: PAYER })).chain, "base");
});

test("a network where the dollar coin has 18 decimals pays out exactly", async () => {
  const w = await shop();
  const s = await newCheckout(w);
  const v = await w.engine.quote(s.client_token, { chain: "bsc", token: usdtBsc.address, mode: "deposit" });
  assert.equal(v.settlement.symbol, "USDC", "the business's own coin where the network has it");
  const usdcBsc = settlementAsset("bsc", "USDC");
  assert.equal(usdcBsc.decimals, 18);
  assert.equal(v.quote!.payAmount, "129000000000000000000");
  await w.engine.ingestDeposit("bsc", ADDR, sent(w, { token: usdtBsc.address, amount: 129n * 10n ** 18n }));
  await w.engine.tick();
  const c = w.convertCalls[0]!;
  assert.deepEqual([c.chain, c.from.chain, c.to.chain, c.to.symbol], ["bsc", "bsc", "bsc", "USDC"]);
  assert.equal(c.minOut, (129n * 10n ** 18n * 9_970n) / 10_000n);
});

test("changing network back restores the main terms; a wallet payment is checked against the network picked", async () => {
  const w = await shop();
  const s = await newCheckout(w);
  await w.engine.quote(s.client_token, { chain: "bsc", token: usdtBsc.address, mode: "deposit" });
  await w.engine.quote(s.client_token, { chain: "base", token: usdcBase.address, mode: "deposit" });
  const v = await w.engine.quote(s.client_token, { chain: "arbitrum", token: usdcArb.address, mode: "wallet" });
  assert.deepEqual(v.settlement, { symbol: "USDC", chain: "arbitrum" });
  assert.equal((await w.engine.session(s.id))!.away, undefined);
  await w.engine.ingestRouterEvent(routerEvent(s.id, { depth: 500 }));
  await w.engine.tick();
  assert.equal((await w.engine.session(s.id))!.state, "settled");
});

test("two payouts on different networks never share a transfer", async () => {
  const w = await shop({ key: (_c, i) => (i === 1 ? ADDR : null) });
  const a = await newCheckout(w);
  await w.engine.quote(a.client_token, { chain: "base", token: usdcBase.address, mode: "deposit" });
  const b = await newCheckout(w);
  const vb = await w.engine.quote(b.client_token, onArbitrum);
  await w.engine.ingestDeposit("base", ADDR, sent(w));
  await w.engine.ingestDeposit("arbitrum", vb.quote!.depositAddress!, sent(w, { txHash: tx("b"), token: usdcArb.address }));
  await w.engine.tick();
  await w.engine.ingestConversionResult(a.id, { txHash: "0xcollect1", outAmount: 129_000_000n, depth: 500, canonical: true, succeeded: true });
  await w.engine.ingestConversionResult(b.id, { txHash: "0xcollect2", outAmount: 129_000_000n, depth: 500, canonical: true, succeeded: true });
  await w.engine.tick();
  await w.engine.tick();
  assert.deepEqual(w.forwardCalls.map((f) => f.chain).sort(), ["arbitrum", "base"]);
});

test("payout addresses per network: checked, announced, held, and saving the same one never restarts its wait", async () => {
  const w = await shop({ payouts: [] });
  const id = w.reg.merchant.id;
  await assert.rejects(w.engine.setNetworkPayouts(id, ["base"], "0x1234"), /isn't a Base address/);
  await assert.rejects(w.engine.setNetworkPayouts(id, [], MERCHANT_ADDR), /at least one/);
  await assert.rejects(w.engine.setNetworkPayouts(id, ["arbitrum"], OTHER), /main payout network/);
  await assert.rejects(w.engine.setNetworkPayouts(id, ["tron"], OTHER), /aren't available/);
  const m = await w.engine.setNetworkPayouts(id, ["base", "bsc"], MERCHANT_ADDR);
  const first = m.networkPayouts!.base!.confirmedAt.getTime();
  await assert.rejects(w.engine.setNetworkPayouts(id, ["base"], MERCHANT_ADDR), /already your address/);
  w.advance(HOUR);
  const again = await w.engine.setNetworkPayouts(id, ["base", "ethereum"], MERCHANT_ADDR);
  assert.equal(again.networkPayouts!.base!.confirmedAt.getTime(), first);
  // One changed character in the middle: the address-poisoning pattern.
  const like = toChecksumAddress(MERCHANT_ADDR.toLowerCase().replace("dc3a0", "dc3a1"));
  assert.notEqual(like, MERCHANT_ADDR);
  await assert.rejects(w.engine.setNetworkPayouts(id, ["polygon"], like), /looks like one you already use/);
  const told = (await w.engine.webhookLog(id)).filter((o) => o.event.type === "project.payout_address_changed").map((o) => o.event.data.chain);
  assert.deepEqual(told.sort(), ["base", "bsc", "ethereum"]);
});

test("a changed payout address is held again, and a payment under way still goes to the address it was given", async () => {
  const w = await shop();
  const s = await newCheckout(w);
  await w.engine.quote(s.client_token, { chain: "base", token: usdcBase.address, mode: "deposit" });
  await w.engine.setNetworkPayouts(w.reg.merchant.id, ["base"], OTHER);
  await w.engine.ingestDeposit("base", ADDR, sent(w));
  await w.engine.tick();
  await w.engine.ingestConversionResult(s.id, { txHash: "0xcollect1", outAmount: 129_000_000n, depth: 500, canonical: true, succeeded: true });
  await w.engine.tick();
  await w.engine.tick();
  assert.equal(w.forwardCalls[0]!.to, MERCHANT_ADDR);
  const next = await newCheckout(w);
  await assert.rejects(w.engine.quote(next.client_token, { chain: "base", token: usdcBase.address, mode: "deposit" }), /doesn't take payments/);
});

/* ---------- sent on the wrong network ---------- */

test("sent on the wrong network: matched, completed and paid out there, and everyone is told", async () => {
  const w = await shop();
  const s = await awaiting(w);
  assert.ok((await w.engine.watchedDepositKeys()).includes(`base:${ADDR.toLowerCase()}`), "watched on every network");
  assert.equal(await w.engine.ingestDeposit("base", ADDR, sent(w)), true);
  await w.engine.tick();
  const v = await w.engine.checkout(s.client_token);
  assert.equal(v.movedFrom, "arbitrum");
  assert.deepEqual(v.payment, { txHash: tx("a"), chain: "base" });
  const done = w.sent.map((h) => JSON.parse(h.body)).find((e) => e.type === "checkout.session.completed");
  assert.equal(done.data.paid_on, "base");
  assert.equal(done.data.asked_on, "arbitrum");
  assert.equal(w.collectCalls[0]!.chain, "base");
  // The watcher reports it again on every poll: still one payment.
  await w.engine.ingestDeposit("base", ADDR, sent(w, { depth: 900 }));
  await w.engine.tick();
  assert.equal(w.collectCalls.length, 1);
  assert.equal(events(w).filter((t) => t === "checkout.session.completed").length, 1);
});

test("wrong network and a different dollar coin, after the checkout expired: still matched", async () => {
  const w = await shop();
  const s = await awaiting(w);
  w.advance(2 * HOUR);
  await w.engine.tick();
  assert.equal((await w.engine.session(s.id))!.state, "expired");
  await w.engine.ingestDeposit("bsc", ADDR, sent(w, { token: usdtBsc.address, amount: 129n * 10n ** 18n }));
  await w.engine.tick();
  assert.equal((await w.engine.session(s.id))!.state, "converting");
});

test("a business asked on another network can be paid by mistake on its main one", async () => {
  const w = await shop();
  const s = await newCheckout(w);
  await w.engine.quote(s.client_token, { chain: "base", token: usdcBase.address, mode: "deposit" });
  await w.engine.ingestDeposit("arbitrum", ADDR, sent(w, { token: usdcArb.address }));
  await w.engine.tick();
  const x = (await w.engine.session(s.id))!;
  assert.deepEqual([x.state, x.movedFrom, x.settlementToken.chain, x.away], ["converting", "base", "arbitrum", undefined]);
});

test("ATTACK: a cent, or anything short, on another network can't move a checkout away from its customer", async () => {
  const w = await shop();
  const s = await awaiting(w);
  for (const [i, amount] of [1n, 10_000n, 999_999n, 100_000_000n].entries()) {
    assert.equal(await w.engine.ingestDeposit("base", ADDR, sent(w, { txHash: tx(String(i + 1)), amount })), false);
  }
  // A full amount that isn't final yet waits: a payment that could still vanish moves nothing.
  assert.equal(await w.engine.ingestDeposit("base", ADDR, sent(w, { txHash: tx("c"), depth: 0 })), false);
  assert.equal(await w.engine.ingestDeposit("base", ADDR, sent(w, { txHash: tx("d"), succeeded: false })), false);
  assert.equal(await w.engine.ingestDeposit("base", ADDR, sent(w, { txHash: tx("e"), canonical: false })), false);
  const before = (await w.engine.session(s.id))!;
  assert.equal(before.quote!.token.chain, "arbitrum");
  // The real customer pays as asked, and it counts.
  await w.engine.ingestDeposit("arbitrum", ADDR, sent(w, { txHash: tx("f"), token: usdcArb.address }));
  await w.engine.tick();
  assert.deepEqual((await w.engine.session(s.id))!.payment, { txHash: tx("f"), chain: "arbitrum" });
  // Only the $100 is worth a person's time, and it is flagged once however often it's seen.
  await w.engine.ingestDeposit("base", ADDR, sent(w, { txHash: tx("4"), amount: 100_000_000n }));
  assert.deepEqual((await w.engine.session(s.id))!.reports!.map((r) => [r.txHash, r.outcome, r.escalated]), [[tx("4"), "wrong_network", true]]);
});

test("ATTACK: an unlisted token, a flagged sender or a coin off its peg gets no further on another network", async () => {
  const fake = await shop();
  const s = await awaiting(fake);
  assert.equal(await fake.engine.ingestDeposit("base", ADDR, sent(fake, { token: OTHER })), false);
  assert.equal((await fake.engine.session(s.id))!.reports, undefined);

  const bad = await shop({ flagged: [PAYER] });
  const b = await awaiting(bad);
  await bad.engine.ingestDeposit("base", ADDR, sent(bad));
  await bad.engine.tick();
  assert.equal((await bad.engine.session(b.id))!.state, "held");
  assert.equal(bad.signerCalls.length, 0);

  const off = await shop({ parityBps: { USDT: -900 } });
  const o = await awaiting(off);
  await off.engine.ingestDeposit("bsc", ADDR, sent(off, { token: usdtBsc.address, amount: 129n * 10n ** 18n }));
  await off.engine.tick();
  assert.notEqual((await off.engine.session(o.id))!.state, "converting");
  assert.equal(off.signerCalls.length, 0);
});

test("what can't be matched goes to a person: no payout there, another key there, a second payment, or an unpriced coin", async () => {
  const none = await shop({ payouts: ["bsc"] });
  const a = await awaiting(none);
  assert.equal(await none.engine.ingestDeposit("base", ADDR, sent(none)), false);
  assert.equal((await none.engine.openReports())[0]!.session.id, a.id);
  assert.ok(events(none).length === 0);
  await none.engine.tick();
  assert.deepEqual(events(none), ["checkout.session.issue_reported"]);

  const key = await shop({ key: (c) => (c === "base" ? OTHER : ADDR) });
  const k = await awaiting(key);
  await key.engine.ingestDeposit("base", ADDR, sent(key));
  assert.equal((await key.engine.session(k.id))!.quote!.token.chain, "arbitrum", "the signer couldn't move it, so it isn't called paid");
  assert.equal((await key.engine.openReports()).length, 1);

  const twice = await shop();
  const t = await awaiting(twice);
  await twice.engine.ingestDeposit("arbitrum", ADDR, sent(twice, { txHash: tx("1"), token: usdcArb.address }));
  await twice.engine.ingestDeposit("base", ADDR, sent(twice, { txHash: tx("2") }));
  const x = (await twice.engine.session(t.id))!;
  assert.deepEqual([x.deposits.length, x.quote!.token.chain, x.reports!.length], [1, "arbitrum", 1]);

  const coin = await shop({ nativeDeposits: true });
  const c = await awaiting(coin);
  await coin.engine.ingestDeposit("base", ADDR, sent(coin, { token: NATIVE, amount: 43n * 10n ** 15n }));
  assert.equal((await coin.engine.session(c.id))!.quote!.token.chain, "arbitrum");
  assert.ok(findVerified("base", NATIVE));
});

test("the customer's own report of a wrong-network payment matches it on the spot", async () => {
  const seen = { ...deposit({ txHash: tx("a"), token: usdcBase.address, senders: [PAYER], depth: 500 }), to: ADDR };
  const w = await shop({ txs: new Map([[`base:${tx("a")}`, [seen]]]) });
  const s = await awaiting(w);
  const r = await w.engine.reportIssue(s.client_token, { category: "not_showing", txHash: tx("a"), chain: "base" });
  assert.equal(r.outcome, "found");
  assert.equal(r.escalated, false);
  assert.equal((await w.engine.checkout(s.client_token)).state, "converting");
});

test("one address, one checkout: nobody else's payment on another network is ever matched", async () => {
  const w = await shop({ store: new MemoryStore() });
  await awaiting(w);
  assert.equal(await w.engine.ingestDeposit("base", OTHER, sent(w)), false);
  assert.equal(await w.engine.ingestDeposit("tron", "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf", deposit({ depth: 60 })), false);
});
