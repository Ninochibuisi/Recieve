/** Paid on Solana: to an address the signer proved, and out again straight from it. Nothing pooled, nothing paid twice. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { findVerified, settlementAsset } from "@recievr/core";
import { Outflows, earningOf, guardSigner } from "../src/index.js";
import { MERCHANT_ADDR, deposit, newCheckout, world } from "./helpers.js";

const SHOP = "8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR";
const DEP = "9hSR6S7WPtxmTojgo6GG3k4yDPecgJY292j7xrsUGWBu";
const HOT = "CiDwVBFgWV9E5MvXWoLgnEgn2hK7rJikbvfWavzAQz3";
const PAYER = "5hXpWBv9AWXyw4VK8NPYMDbbCKgCnUNsNNuQ3SqH1qfT";
const TYPO = "GcdayuLaLyrdmUu324nahyv33G5poQdLUEZ1nEytDeP";
const usdc = settlementAsset("solana", "USDC"), usdt = settlementAsset("solana", "USDT");
const HOUR = 3_600_000;
const on = { chain: "solana" as const, token: usdc.address, mode: "deposit" as const };

type O = Omit<NonNullable<Parameters<typeof world>[0]>, "solana"> & { wallets?: string[]; pay?: (n: number) => { txHash: string } };
async function shop(o: O = {}) {
  const { wallets = [SHOP], pay, ...rest } = o;
  const w = await world({ aged: true, ...rest, solana: { deposits: () => DEP, hot: HOT, wallets: new Set(wallets), ...(pay ? { pay } : {}) } });
  if (wallets.includes(SHOP)) await w.engine.setNetworkPayouts(w.reg.merchant.id, ["solana"], SHOP);
  w.advance(25 * HOUR);
  return w;
}
type W = Awaited<ReturnType<typeof shop>>;
const arrive = (w: W, over: object = {}) => w.engine.ingestDeposit("solana", DEP, deposit({ txHash: "Dep1", token: usdc.address, amount: 129_000_000n, senders: [PAYER], depth: 32, seenAt: w.now(), ...over }));
const out = (to: string, amount: bigint, i: number, over: object = {}) => ({ chain: "solana" as const, txHash: "SoLPay1", logIndex: i, token: usdc.address, from: DEP, to, amount, depth: 32, canonical: true, succeeded: true, ...over });
const state = async (w: W, id: string) => (await w.engine.session(id))!.state;
async function paid(w: W) {
  const s = await newCheckout(w);
  await w.engine.quote(s.client_token, on);
  await arrive(w);
  await w.engine.tick();
  return s;
}

test("paid on Solana: one transaction from the checkout's own address to the business, with the fee split off", async () => {
  const w = await shop();
  const s = await newCheckout(w);
  const c = await w.engine.checkout(s.client_token);
  assert.ok(c.merchant.networks!.includes("solana"));
  assert.deepEqual(c.merchant.onlyCoin, { solana: usdc.address });
  const v = await w.engine.quote(s.client_token, on);
  assert.equal(v.quote!.depositAddress, DEP);
  assert.match(v.quote!.uri!, new RegExp(`^solana:${DEP}\\?amount=129(\\.0+)?&spl-token=${usdc.address}`));
  await arrive(w, { depth: 31 });
  await w.engine.tick();
  assert.equal(w.directCalls.length, 0, "not final, not paid out");
  await arrive(w);
  await w.engine.tick();
  assert.deepEqual(w.directCalls.map(({ token, ...r }) => ({ ...r, token: token.address })), [{ idempotencyKey: `direct:${s.id}`, chain: "solana", token: usdc.address, source: { address: DEP, index: 41 }, to: SHOP, toAmount: 127_710_000n, feeTo: HOT, feeAmount: 1_290_000n }]);
  assert.equal(w.collectCalls.length + w.convertCalls.length + w.forwardCalls.length, 0, "never through a shared wallet");
  await w.engine.ingestTunnelTransfer(s.id, out(SHOP, 127_710_000n, 2));
  await w.engine.ingestTunnelTransfer(s.id, out(HOT, 1_290_000n, 3));
  await w.engine.tick();
  assert.equal(await state(w, s.id), "settled");
  const done = (await w.engine.session(s.id))!;
  assert.equal(w.engine.forwarderOf(done), null);
  assert.equal(earningOf(done, {})!.amount, 1_290_000n);
});

test("ATTACK: a payout is settled only by the right coin, from this address, to the business, in full and final", async () => {
  const w = await shop();
  const s = await paid(w);
  const wrong = [out(SHOP, 127_709_999n, 2), out(SHOP, 127_710_000n, 2, { depth: 31 }), out(SHOP, 127_710_000n, 2, { from: HOT }), out(SHOP, 127_710_000n, 2, { token: usdt.address }), out(PAYER, 127_710_000n, 2), out(SHOP, 127_710_000n, 2, { txHash: "SomeoneElses" }), out(SHOP, 127_710_000n, 2, { succeeded: false }), out(SHOP, 127_710_000n, 2, { canonical: false })];
  for (const t of wrong) {
    await w.engine.ingestTunnelTransfer(s.id, t);
    await w.engine.tick();
    assert.equal(await state(w, s.id), "converting", JSON.stringify(t, (_k, v) => (typeof v === "bigint" ? String(v) : v)));
  }
  await w.engine.ingestTunnelTransfer(s.id, out(SHOP, 127_710_000n, 2));
  await w.engine.tick();
  assert.equal(await state(w, s.id), "settled");
});

test("a payout nobody has seen is asked for again: same key, same amounts, and either transaction settles it", async () => {
  const w = await shop({ pay: (n) => ({ txHash: n < 3 ? "SoLPay1" : "SoLPay2" }) });
  const s = await paid(w);
  for (let i = 0; i < 5; i++) await w.engine.tick();
  assert.equal(w.directCalls.length, 1, "not hammered");
  await arrive(w, { txHash: "Dep2", amount: 5_000_000n, logIndex: 0 });
  w.advance(6 * 60_000);
  await w.engine.tick();
  w.advance(6 * 60_000);
  await w.engine.tick();
  assert.equal(w.directCalls.length, 3);
  for (const c of w.directCalls) assert.deepEqual(c, w.directCalls[0], "a later top-up never changes a payout already asked for");
  assert.deepEqual((await w.engine.session(s.id))!.conversion!.hashes, ["SoLPay1", "SoLPay2"]);
  await w.engine.ingestTunnelTransfer(s.id, out(SHOP, 127_710_000n, 2, { txHash: "SoLPay2" }));
  await w.engine.tick();
  assert.equal(await state(w, s.id), "settled");
});

test("small payments keep the minimum fee, and still settle", async () => {
  const w = await shop();
  const s = await w.engine.createSession(w.reg.apiKey, { amount_cents: 500, reference: "small" }, "small-000000001");
  await w.engine.quote(s.client_token, on);
  await arrive(w, { amount: 5_000_000n });
  await w.engine.tick();
  assert.deepEqual([w.directCalls[0]!.toAmount, w.directCalls[0]!.feeAmount], [4_750_000n, 250_000n]);
  await w.engine.ingestTunnelTransfer(s.id, out(SHOP, 4_750_000n, 2));
  await w.engine.tick();
  assert.equal(await state(w, s.id), "settled");
});

test("only the business's own coin: another one is refused at the start, and set aside if it arrives anyway", async () => {
  const w = await shop();
  const s = await newCheckout(w);
  await assert.rejects(w.engine.quote(s.client_token, { ...on, token: usdt.address }), /this shop takes USDC/);
  await assert.rejects(w.engine.quote(s.client_token, { ...on, token: "native" }), /./);
  await assert.rejects(w.engine.quote(s.client_token, { ...on, token: findVerified("solana", "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN")!.address }), /this shop takes USDC/);
  await assert.rejects(w.engine.quote(s.client_token, { ...on, mode: "wallet" }), /connected wallet/);
  await w.engine.quote(s.client_token, on);
  await arrive(w, { token: usdt.address });
  await w.engine.tick();
  assert.equal(await state(w, s.id), "awaiting_payment");
  assert.equal(w.directCalls.length, 0);
  assert.ok((await w.engine.session(s.id))!.notes.some((n) => /another coin/.test(typeof n === "string" ? n : JSON.stringify(n))));
});

test("flagged or unknown senders are held, never paid on", async () => {
  for (const senders of [[PAYER], []]) {
    const w = await shop({ flagged: [PAYER] });
    const s = await newCheckout(w);
    await w.engine.quote(s.client_token, on);
    await arrive(w, { senders });
    await w.engine.tick();
    assert.equal(await state(w, s.id), "held");
    assert.equal(w.directCalls.length, 0);
  }
});

test("ATTACK: a payout address with a typo is refused, and a wallet that has gone stops the network being offered", async () => {
  const w = await shop({ wallets: [] });
  const id = w.reg.merchant.id;
  await assert.rejects(w.engine.setNetworkPayouts(id, ["solana"], TYPO), /can't find a wallet/);
  await assert.rejects(w.engine.setNetworkPayouts(id, ["solana"], HOT), /belongs to Recievr/i);
  await assert.rejects(w.engine.setNetworkPayouts(id, ["solana"], MERCHANT_ADDR), /isn't a Solana address/);
  await assert.rejects(w.engine.setNetworkPayouts(id, ["solana", "base"], SHOP), /./, "one address can't serve both kinds of network");
  const wallets = new Set([SHOP]);
  const z = await world({ aged: true, solana: { deposits: () => DEP, hot: HOT, wallets } });
  await z.engine.setNetworkPayouts(z.reg.merchant.id, ["solana"], SHOP);
  const early = await newCheckout(z);
  await assert.rejects(z.engine.quote(early.client_token, on), /doesn't take payments/, "the 24-hour hold applies");
  z.advance(25 * HOUR);
  wallets.clear();
  const s = await newCheckout(z);
  await assert.rejects(z.engine.quote(s.client_token, on), /isn't available right now/);
});

test("not offered at all on a server without Solana", async () => {
  const w = await world({ aged: true, payoutsPerNetwork: {} });
  assert.ok(!w.engine.payoutNetworks().includes("solana"));
  await assert.rejects(w.engine.setNetworkPayouts(w.reg.merchant.id, ["solana"], SHOP), /aren't available/);
});

test("a changed payout address never redirects a payment already under way", async () => {
  const w = await shop({ wallets: [SHOP, PAYER] });
  const s = await newCheckout(w);
  await w.engine.quote(s.client_token, on);
  await w.engine.setNetworkPayouts(w.reg.merchant.id, ["solana"], PAYER);
  await arrive(w, { senders: ["Vote111111111111111111111111111111111111111"] });
  await w.engine.tick();
  assert.equal(w.directCalls[0]!.to, SHOP);
});

test("the signer saying wait is waited for; refusing over and over goes to a person", async () => {
  const w = await shop({ signerFails: "pending" });
  const s = await paid(w);
  for (let i = 0; i < 12; i++) await w.engine.tick();
  assert.equal(await state(w, s.id), "paid");
  const x = await shop({ signerFails: true });
  const f = await paid(x);
  for (let i = 0; i < 12; i++) await x.engine.tick();
  assert.equal(await state(x, f.id), "failed");
});

test("pausing money out stops Solana payouts too", async () => {
  let asked = 0;
  const signer = { convert: async () => ({ txHash: "" }), forward: async () => ({ txHash: "" }), payDirect: async () => (asked++, { txHash: "x" }) };
  const paused = { paused: async () => true } as unknown as Outflows;
  await assert.rejects(guardSigner(signer, paused).payDirect!({} as never), /paused/);
  assert.equal(asked, 0);
  await guardSigner(signer, { paused: async () => false } as unknown as Outflows).payDirect!({} as never);
  assert.equal(asked, 1);
});
