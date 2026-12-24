import assert from "node:assert/strict";
import { test } from "node:test";
import { NATIVE } from "@recievr/core";
import { BTC_DEPOSITS, BTC_FEE, BTC_MERCHANT, BTC_MERCHANT_2, deposit, newCheckout, usdcArb, world } from "./helpers.js";

const HOUR = 3_600_000;
const PAYER = "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh";
const tx = (n: number) => n.toString(16).padStart(64, "a");

async function ready(opts: Parameters<typeof world>[0] = {}) {
  const w = await world({ bitcoin: {}, ...opts });
  await w.engine.setCoinPayout(w.reg.merchant.id, "bitcoin", BTC_MERCHANT);
  w.advance(25 * HOUR);
  return w;
}

test("a Bitcoin payout address is checked like the main one, announced, and held for 24 hours", async () => {
  const w = await world({ bitcoin: {} });
  const id = w.reg.merchant.id;
  await assert.rejects(w.engine.setCoinPayout(id, "bitcoin", "bc1qnotanaddress"), /isn't a Bitcoin address/);
  await assert.rejects(w.engine.setCoinPayout(id, "bitcoin", "0x14dC79964da2C08b23698B3D3cc7Ca32193d9955"), /isn't a Bitcoin address/);
  await assert.rejects(w.engine.setCoinPayout(id, "arbitrum", BTC_MERCHANT), /main payout coin/);
  await w.engine.setCoinPayout(id, "bitcoin", BTC_MERCHANT);
  await assert.rejects(w.engine.setCoinPayout(id, "bitcoin", BTC_MERCHANT), /already your address/);
  const changed = (await w.engine.webhookLog(id)).find((o) => o.event.type === "project.payout_address_changed");
  assert.equal(changed?.event.data.chain, "bitcoin");
  assert.equal(changed?.event.data.new_address, BTC_MERCHANT);

  // Held: the checkout doesn't list Bitcoin and a quote is refused, until 24 hours have passed.
  const s = await newCheckout(w, 10_000);
  assert.ok(!(await w.engine.checkout(s.client_token)).merchant.networks?.includes("bitcoin"));
  await assert.rejects(w.engine.quote(s.client_token, { chain: "bitcoin", token: NATIVE, mode: "deposit" }), /can't take Bitcoin right now/);
  w.advance(25 * HOUR);
  const later = await newCheckout(w, 10_000);
  const nets = (await w.engine.checkout(later.client_token)).merchant.networks;
  assert.ok(!nets || nets.includes("bitcoin"), "no list means every network");
});

test("a Bitcoin checkout: priced from live sources, paid to a fresh address, paid out in one transaction once confirmed", async () => {
  const w = await ready();
  const s = await newCheckout(w, 10_000);
  const v = await w.engine.quote(s.client_token, { chain: "bitcoin", token: NATIVE, mode: "deposit" });
  const q = v.quote!;
  assert.equal(q.payAmount, "100000", "$100 at $100,000 a coin is 100,000 of its smallest unit");
  assert.equal(q.depositAddress, BTC_DEPOSITS[0]);
  assert.match(q.uri ?? "", /^bitcoin:bc1q/);

  // Seen unconfirmed: confirming only, nothing sent.
  await w.engine.ingestDeposit("bitcoin", BTC_DEPOSITS[0]!, deposit({ txHash: tx(1), logIndex: 1, token: NATIVE, amount: 100_000n, senders: [PAYER], depth: 0, seenAt: w.now() }));
  await w.engine.tick();
  assert.equal((await w.engine.checkout(s.client_token)).state, "confirming");
  assert.equal(w.sweepCalls.length, 0);

  // Two confirmations, both data services agreeing: paid, and the payout goes out.
  await w.engine.ingestDeposit("bitcoin", BTC_DEPOSITS[0]!, deposit({ txHash: tx(1), logIndex: 1, token: NATIVE, amount: 100_000n, senders: [PAYER], depth: 2, seenAt: w.now() }));
  await w.engine.tick();
  assert.equal(w.sweepCalls.length, 1);
  const sw = w.sweepCalls[0]!;
  assert.deepEqual(sw.inputs, [{ txid: tx(1), vout: 1, amount: 100_000n, address: BTC_DEPOSITS[0], index: 0 }]);
  assert.equal(sw.to, BTC_MERCHANT);
  assert.equal(sw.feeTo, BTC_FEE);
  assert.ok(sw.feeAmount > 0n && sw.feeAmount < 2_000n, "Recievr's fee, about 1%");
  assert.equal(sw.maxNetworkFee, 10_000n, "the network fee may take at most a tenth");
  assert.equal(sw.idempotencyKey, `sweep:${s.id}`);
  assert.equal((await w.engine.checkout(s.client_token)).state, "converting");

  // Settled only once our payout is confirmed on both data services.
  const payout = `${"5".repeat(62)}01`;
  w.btcDepth.set(payout, 1);
  await w.engine.tick();
  assert.equal((await w.engine.checkout(s.client_token)).state, "converting");
  w.btcDepth.set(payout, 2);
  await w.engine.tick();
  assert.equal((await w.engine.checkout(s.client_token)).state, "settled");
  const settled = (await w.engine.webhookLog(w.reg.merchant.id)).find((o) => o.event.type === "payout.settled");
  assert.equal(settled?.event.data.to, BTC_MERCHANT);
  assert.equal(settled?.event.data.amount, String(100_000n - sw.feeAmount - 2_000n));
  assert.equal(settled?.event.data.network_fee, "2000");
  await w.engine.tick();
  assert.equal(w.sweepCalls.length, 1, "never sent twice");
});

test("Bitcoin is only for payments of $20 or more, only in the coin itself, and refused without a live price", async () => {
  const w = await ready();
  const small = await newCheckout(w, 1_500);
  assert.ok(!(await w.engine.checkout(small.client_token)).merchant.networks?.includes("bitcoin"));
  await assert.rejects(w.engine.quote(small.client_token, { chain: "bitcoin", token: NATIVE, mode: "deposit" }), /\$20 or more/);
  const s = await newCheckout(w, 5_000);
  await assert.rejects(w.engine.quote(s.client_token, { chain: "bitcoin", token: usdcArb.address, mode: "deposit" }), /send BTC/);
  await assert.rejects(w.engine.quote(s.client_token, { chain: "bitcoin", token: NATIVE, mode: "wallet" }), /send BTC|connected wallet/);
  const noWatch = await world();
  await noWatch.engine.setCoinPayout(noWatch.reg.merchant.id, "bitcoin", BTC_MERCHANT);
  noWatch.advance(25 * HOUR);
  const n = await newCheckout(noWatch, 5_000);
  assert.ok(!(await noWatch.engine.checkout(n.client_token)).merchant.networks?.includes("bitcoin"), "a server that doesn't watch Bitcoin never lists it");
  await assert.rejects(noWatch.engine.quote(n.client_token, { chain: "bitcoin", token: NATIVE, mode: "deposit" }), /isn't available right now/);
});

test("the payout address is fixed when the checkout starts: a change made afterwards never redirects its money", async () => {
  const w = await ready();
  const s = await newCheckout(w, 10_000);
  await w.engine.quote(s.client_token, { chain: "bitcoin", token: NATIVE, mode: "deposit" });
  await w.engine.setCoinPayout(w.reg.merchant.id, "bitcoin", BTC_MERCHANT_2);
  await w.engine.ingestDeposit("bitcoin", BTC_DEPOSITS[0]!, deposit({ txHash: tx(2), logIndex: 0, token: NATIVE, amount: 100_000n, senders: [PAYER], depth: 3, seenAt: w.now() }));
  await w.engine.tick();
  assert.equal(w.sweepCalls[0]?.to, BTC_MERCHANT);
  // And the new address is held: the next checkout can't use Bitcoin for a day.
  const next = await newCheckout(w, 10_000);
  await assert.rejects(w.engine.quote(next.client_token, { chain: "bitcoin", token: NATIVE, mode: "deposit" }), /can't take Bitcoin right now/);
});

test("a payment with an unknown sender is held for a person, and nothing is sent", async () => {
  const w = await ready();
  const s = await newCheckout(w, 10_000);
  await w.engine.quote(s.client_token, { chain: "bitcoin", token: NATIVE, mode: "deposit" });
  await w.engine.ingestDeposit("bitcoin", BTC_DEPOSITS[0]!, deposit({ txHash: tx(3), logIndex: 0, token: NATIVE, amount: 100_000n, senders: [], depth: 3, seenAt: w.now() }));
  await w.engine.tick();
  assert.equal((await w.engine.checkout(s.client_token)).state, "held");
  assert.equal(w.sweepCalls.length, 0);
});

test("a payout the signer can't send yet (fees too high) is retried, then given to a person; never sent with a wrong total", async () => {
  const w = await ready({ bitcoin: { sweepFails: true } });
  const s = await newCheckout(w, 10_000);
  await w.engine.quote(s.client_token, { chain: "bitcoin", token: NATIVE, mode: "deposit" });
  await w.engine.ingestDeposit("bitcoin", BTC_DEPOSITS[0]!, deposit({ txHash: tx(4), logIndex: 0, token: NATIVE, amount: 100_000n, senders: [PAYER], depth: 3, seenAt: w.now() }));
  for (let i = 0; i < 6; i++) await w.engine.tick();
  const st = (await w.engine.checkout(s.client_token)).state;
  assert.ok(st === "failed", `after the signer's limit of tries a person takes over, got ${st}`);

  // The signer claiming more network fee than allowed is refused by the engine too.
  const greedy = await ready({ bitcoin: { networkFee: 50_000n } });
  const g = await newCheckout(greedy, 10_000);
  await greedy.engine.quote(g.client_token, { chain: "bitcoin", token: NATIVE, mode: "deposit" });
  await greedy.engine.ingestDeposit("bitcoin", BTC_DEPOSITS[0]!, deposit({ txHash: tx(5), logIndex: 0, token: NATIVE, amount: 100_000n, senders: [PAYER], depth: 3, seenAt: greedy.now() }));
  await greedy.engine.tick();
  assert.equal((await greedy.engine.checkout(g.client_token)).state, "paid", "not marked as sending");
});

test("a payout waiting for fees to fall asks for exactly the same outputs every time, even after another payment arrives", async () => {
  const w = await ready({ bitcoin: { sweepFails: "pending" } });
  const s = await newCheckout(w, 10_000);
  await w.engine.quote(s.client_token, { chain: "bitcoin", token: NATIVE, mode: "deposit" });
  await w.engine.ingestDeposit("bitcoin", BTC_DEPOSITS[0]!, deposit({ txHash: tx(6), logIndex: 0, token: NATIVE, amount: 100_000n, senders: [PAYER], depth: 3, seenAt: w.now() }));
  await w.engine.tick();
  assert.equal(w.sweepCalls.length, 1);
  // A second payment to the same address while the first payout waits: never added to the request the signer holds.
  await w.engine.ingestDeposit("bitcoin", BTC_DEPOSITS[0]!, deposit({ txHash: tx(7), logIndex: 0, token: NATIVE, amount: 5_000n, senders: [PAYER], depth: 3, seenAt: w.now() }));
  await w.engine.tick();
  await w.engine.tick();
  assert.equal(w.sweepCalls.length, 3);
  for (const c of w.sweepCalls) assert.deepEqual(c, w.sweepCalls[0], "every retry is the same request");
  assert.deepEqual(w.sweepCalls[0]!.inputs.map((i) => i.txid), [tx(6)]);
  assert.equal((await w.engine.checkout(s.client_token)).state, "converting", "sent on the third try, and not counted as a failure before");
});

test("Bitcoin dust: outputs worth less than their own spending fee never count and never join a payout", async () => {
  const w = await ready();
  const s = await newCheckout(w, 10_000);
  await w.engine.quote(s.client_token, { chain: "bitcoin", token: NATIVE, mode: "deposit" });
  for (let i = 0; i < 20; i++) assert.equal(await w.engine.ingestDeposit("bitcoin", BTC_DEPOSITS[0]!, deposit({ txHash: tx(100 + i), logIndex: 0, token: NATIVE, amount: 546n, senders: [PAYER], depth: 3, seenAt: w.now() })), false);
  await w.engine.ingestDeposit("bitcoin", BTC_DEPOSITS[0]!, deposit({ txHash: tx(9), logIndex: 0, token: NATIVE, amount: 100_000n, senders: [PAYER], depth: 3, seenAt: w.now() }));
  await w.engine.tick();
  assert.deepEqual(w.sweepCalls[0]?.inputs.map((i) => i.txid), [tx(9)]);
});
