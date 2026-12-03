/**
 * Each company's money is kept apart and paid out in batches at random
 * times, so nobody watching the chain can add up a company's revenue, link
 * two companies, or match a transfer to an order.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { findVerified, type ChainTransfer } from "@recieve/core";
import type { EnginePorts } from "../src/index.js";
import { MERCHANT_ADDR, deposit, usdcArb, vaultAddr, world } from "./helpers.js";

const usdtArb = findVerified("arbitrum", "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9")!;
const OTHER_MERCHANT = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const DEPOSITS = [
  "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc",
  "0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f",
  "0xa0Ee7A142d267C1f36714E4a8F75612F20a79720",
  "0xBcd4042DE499D14e55001CcbB24a551F3b954096",
];

type W = Awaited<ReturnType<typeof world>>;

async function setup(opts: Parameters<typeof world>[0] = {}) {
  let next = 0;
  const w = await world({ vaults: true, allocate: () => DEPOSITS[next++] as string, ...opts });
  const other = await w.engine.registerMerchant({
    name: "Harbor Supply",
    domain: "harbor.example",
    webhookUrl: "https://harbor.example/hooks",
    allowedOrigins: ["https://harbor.example"],
    settlement: { chain: "arbitrum", symbol: "USDC", address: OTHER_MERCHANT },
  });
  w.advance(25 * 3600_000); // new payout addresses unlock after 24 hours
  return { w, other };
}

/** A paid, converted checkout, now waiting to be paid out. */
async function paid(w: W, apiKey: string, i: number, cents = 12_900) {
  const s = await w.engine.createSession(apiKey, { amount_cents: cents, reference: `Order ${i}` }, `idem-vault-${i}-${cents}`);
  const q = await w.engine.quote(s.client_token, { chain: "arbitrum", token: usdtArb.address, mode: "deposit" });
  const address = q.quote?.depositAddress as string;
  const amount = BigInt(q.quote?.payAmount as string);
  await w.engine.ingestDeposit("arbitrum", address, deposit({ txHash: `0xpay${i}`, token: usdtArb.address, amount, senders: ["0x8626f6940E2eb28930eFb4CeF49B2d1F2C9C1199"], depth: 300, seenAt: w.now() }));
  await w.engine.tick();
  const conv = (await w.engine.session(s.id))!.conversion!;
  await w.engine.ingestConversionResult(s.id, { txHash: "0xconv1", outAmount: (conv.amountIn * 999n) / 1000n, depth: 300, canonical: true, succeeded: true });
  await w.engine.tick();
  return s.id;
}

const landed = (from: string, to: string, amount: bigint, txHash: string): ChainTransfer => ({ chain: "arbitrum", txHash, logIndex: 0, token: usdcArb.address, from, to, amount, depth: 300, canonical: true, succeeded: true });

test("each company has its own wallet: payments are converted into it and paid out from it", async () => {
  const { w, other } = await setup();
  assert.notEqual(w.reg.merchant.vault, undefined);
  assert.notEqual(w.reg.merchant.vault, other.merchant.vault, "two companies never share a wallet");

  const a = await paid(w, w.reg.apiKey, 1);
  const b = await paid(w, other.apiKey, 2);
  assert.deepEqual(
    w.convertCalls.map((c) => [c.recipient, c.vault]),
    [
      [vaultAddr(1), 1],
      [vaultAddr(2), 2],
    ],
  );
  await w.engine.tick();
  const byTo = new Map(w.forwardCalls.map((p) => [p.to, p]));
  assert.equal(byTo.get(MERCHANT_ADDR)?.from, vaultAddr(1));
  assert.equal(byTo.get(MERCHANT_ADDR)?.vault, 1);
  assert.equal(byTo.get(OTHER_MERCHANT)?.from, vaultAddr(2));
  assert.equal(byTo.get(OTHER_MERCHANT)?.vault, 2);
  assert.equal(w.forwardCalls.length, 2, "two companies' payments never go out in the same transfer");

  // A transfer from the shared wallet, or from the other company's wallet, doesn't settle it.
  const pa = byTo.get(MERCHANT_ADDR)!;
  const tx = (await w.engine.session(a))!.forward!.hashes[0] as string;
  await w.engine.ingestForwardTransfer(a, landed(vaultAddr(2), MERCHANT_ADDR, pa.merchantAmount, tx));
  await w.engine.tick();
  assert.equal((await w.engine.session(a))!.state, "forwarding");
  await w.engine.ingestForwardTransfer(a, landed(vaultAddr(1), MERCHANT_ADDR, pa.merchantAmount, tx));
  await w.engine.tick();
  assert.equal((await w.engine.session(a))!.state, "settled");
  assert.equal((await w.engine.session(b))!.state, "forwarding");
});

test("payouts wait a random time, then a company's payments go out together in one transfer", async () => {
  // float 0.5 over 30 minutes to 6 hours: a wait of 3 hours 15 minutes.
  const { w } = await setup({ delay: [1800, 21_600], float: () => 0.5 });
  const ids = [await paid(w, w.reg.apiKey, 1, 12_900)];
  w.advance(20 * 60_000);
  ids.push(await paid(w, w.reg.apiKey, 2, 4_500));
  w.advance(20 * 60_000);
  ids.push(await paid(w, w.reg.apiKey, 3, 78_000));
  w.advance(60 * 60_000);
  await w.engine.tick();
  assert.equal(w.forwardCalls.length, 0, "nothing is paid out the moment it's converted");

  w.advance(100 * 60_000); // past the first payment's wait of 3 hours 15 minutes
  await w.engine.tick();
  assert.equal(w.forwardCalls.length, 1, "one transfer for all three");
  const plan = w.forwardCalls[0]!;
  const sessions = await Promise.all(ids.map(async (id) => (await w.engine.session(id))!));
  const shares = sessions.map((s) => s.forward!.batch!.share);
  assert.equal(plan.merchantAmount, shares.reduce((x, y) => x + y, 0n), "the transfer is the sum of the three, matching no single order");
  assert.ok(sessions.every((s) => s.forward!.hashes[0] === "0xfwd1" && s.forward!.batch!.members.length === 3));

  for (const id of ids) await w.engine.ingestForwardTransfer(id, landed(vaultAddr(1), MERCHANT_ADDR, plan.merchantAmount, "0xfwd1"));
  await w.engine.tick();
  for (const id of ids) assert.equal((await w.engine.session(id))!.state, "settled");

  // The company still gets one notice per order, with its own amount and the batch it went out in.
  const settled = w.sent.map((h) => JSON.parse(h.body)).filter((e) => e.type === "payout.settled" && e.data.to === MERCHANT_ADDR);
  assert.equal(settled.length, 3);
  assert.deepEqual(settled.map((e) => e.data.amount).sort(), shares.map(String).sort());
  assert.ok(settled.every((e) => e.data.batch_size === 3 && e.data.batch_amount === plan.merchantAmount.toString() && e.data.tx_hash === "0xfwd1"));
});

test("a refused batch is retried as the same batch, so it can never be paid twice", async () => {
  const { w } = await setup({ delay: [60, 60] });
  const signer = (w.engine as unknown as { ports: EnginePorts }).ports.signer;
  const real = signer.forward.bind(signer);
  const keys: string[] = [];
  let refuse = true;
  signer.forward = async (p) => {
    keys.push(p.idempotencyKey);
    if (refuse) throw new Error("signer busy");
    return real(p);
  };
  const a = await paid(w, w.reg.apiKey, 1);
  const b = await paid(w, w.reg.apiKey, 2);
  w.advance(120_000);
  await w.engine.tick();
  refuse = false;
  await w.engine.tick();
  assert.ok(keys.length >= 2);
  assert.equal(new Set(keys).size, 1, "every attempt carries the same key");
  const [sa, sb] = [(await w.engine.session(a))!, (await w.engine.session(b))!];
  assert.equal(sa.forward!.hashes.length, 1);
  assert.deepEqual(sa.forward!.hashes, sb.forward!.hashes);
});

test("a batch cut short by a restart is completed, not sent with a missing payment", async () => {
  const { w } = await setup({ delay: [60, 60] });
  const a = await paid(w, w.reg.apiKey, 1);
  const b = await paid(w, w.reg.apiKey, 2);
  // Simulate a restart after the batch was recorded on the first payment only.
  const signer = (w.engine as unknown as { ports: EnginePorts }).ports.signer;
  const real = signer.forward.bind(signer);
  signer.forward = async () => Promise.reject(new Error("crashed"));
  w.advance(120_000);
  await w.engine.tick();
  const store = (w.engine as unknown as { store: { getSession(id: string): Promise<{ value: any; version: number }>; saveSession(s: unknown, v: number, e: unknown[]): Promise<number> } }).store;
  const sb = await store.getSession(b);
  delete sb.value.forward.plan;
  delete sb.value.forward.batch;
  sb.value.forward.attempts = 0;
  await store.saveSession(sb.value, sb.version, []);

  signer.forward = real;
  await w.engine.tick();
  assert.equal(w.forwardCalls.length, 1);
  const [xa, xb] = [(await w.engine.session(a))!, (await w.engine.session(b))!];
  assert.equal(xb.forward!.plan!.idempotencyKey, xa.forward!.plan!.idempotencyKey, "the missing payment rejoined its batch");
  assert.equal(w.forwardCalls[0]!.merchantAmount, xa.forward!.batch!.share + xb.forward!.batch!.share);
  assert.deepEqual(xa.forward!.hashes, xb.forward!.hashes);
});
