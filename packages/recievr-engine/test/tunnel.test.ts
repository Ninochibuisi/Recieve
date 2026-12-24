/**
 * Tunnel payments: the customer pays a one-time forwarder address whose
 * contract can only pay the merchant. Recievr only asks its relayer to push
 * the money on, and counts it settled from the chain's own transfers.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { NATIVE, findVerified, type ChainTransfer } from "@recievr/core";
import { MERCHANT_ADDR, deposit, newCheckout, tunnelAddr, usdcArb, world } from "./helpers.js";

const usdtArb = findVerified("arbitrum", "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9")!;
const TREASURY = "0x7E00000000000000000000000000000000000000";
const PAYER = "0x8626f6940E2eb28930eFb4CeF49B2d1F2C9C1199";

type W = Awaited<ReturnType<typeof world>>;

async function checkout(w: W, token = usdcArb.address) {
  const s = await w.engine.createSession(w.reg.apiKey, { amount_cents: 12_900, reference: "Order 1042" }, `idem-tunnel-${Math.random().toString(36).slice(2, 10)}`);
  const v = await w.engine.quote(s.client_token, { chain: "arbitrum", token, mode: "deposit" });
  return { id: s.id, token: s.client_token, address: v.quote!.depositAddress as string, payAmount: BigInt(v.quote!.payAmount) };
}

const move = (txHash: string, from: string, to: string, amount: bigint, depth = 300, over: Partial<ChainTransfer> = {}): ChainTransfer => ({
  chain: "arbitrum",
  txHash,
  logIndex: to === TREASURY ? 1 : 0,
  token: usdcArb.address,
  from,
  to,
  amount,
  depth,
  canonical: true,
  succeeded: true,
  ...over,
});

test("a merchant address still in its 24-hour wait is never baked into a forwarder", async () => {
  const w = await world({ tunnel: true });
  const c = await checkout(w);
  const s = (await w.engine.session(c.id))!;
  assert.equal(s.tunnel, undefined);
  assert.notEqual(c.address, tunnelAddr(s.ref), "it uses the ordinary address meanwhile");
});

test("paid in the merchant's own token: pushed straight to the merchant, settled from the chain's transfers", async () => {
  const w = await world({ tunnel: true });
  w.advance(25 * 3600_000);
  const c = await checkout(w);
  const s0 = (await w.engine.session(c.id))!;
  assert.equal(c.address, tunnelAddr(s0.ref), "the address is the checkout's own forwarder");
  assert.deepEqual(s0.tunnel?.intent, { ref: s0.ref, merchant: MERCHANT_ADDR, token: usdcArb.address });

  await w.engine.ingestDeposit("arbitrum", c.address, deposit({ txHash: "0xpay1", token: usdcArb.address, amount: c.payAmount, senders: [PAYER], depth: 300, seenAt: w.now() }));
  await w.engine.tick();
  assert.equal((await w.engine.session(c.id))!.state, "converting");
  assert.equal(w.flushCalls.length, 1);
  assert.equal(w.flushCalls[0]!.minOut, c.payAmount, "no conversion: the whole amount goes on");
  assert.equal(w.convertCalls.length + w.forwardCalls.length, 0, "Recievr's own wallets are never used");

  const net = (c.payAmount * 9_900n) / 10_000n;
  const fee = c.payAmount - net;
  // A look-alike transfer in someone else's transaction, or one short, settles nothing.
  await w.engine.ingestTunnelTransfer(c.id, move("0xother", c.address, MERCHANT_ADDR, net));
  await w.engine.ingestTunnelTransfer(c.id, move("0xflush1", c.address, MERCHANT_ADDR, net, 2));
  await w.engine.tick();
  assert.equal((await w.engine.session(c.id))!.state, "converting", "not deep enough yet");

  await w.engine.ingestTunnelTransfer(c.id, move("0xflush1", c.address, MERCHANT_ADDR, net));
  await w.engine.ingestTunnelTransfer(c.id, move("0xflush1", c.address, TREASURY, fee));
  await w.engine.tick();
  const s = (await w.engine.session(c.id))!;
  assert.equal(s.state, "settled");
  const settled = w.sent.map((h) => JSON.parse(h.body)).find((e) => e.type === "payout.settled");
  assert.deepEqual(
    { amount: settled.data.amount, fee: settled.data.fee, to: settled.data.to, direct: settled.data.direct, tx: settled.data.tx_hash },
    { amount: net.toString(), fee: fee.toString(), to: MERCHANT_ADDR, direct: true, tx: "0xflush1" },
  );
  assert.equal(BigInt(settled.data.fee) * 10_000n / c.payAmount, 100n, "the fee is 1%");
});

test("a transfer that didn't come out of this checkout's forwarder, or failed, settles nothing", async () => {
  const w = await world({ tunnel: true });
  w.advance(25 * 3600_000);
  const c = await checkout(w);
  await w.engine.ingestDeposit("arbitrum", c.address, deposit({ txHash: "0xpay1", token: usdcArb.address, amount: c.payAmount, senders: [PAYER], depth: 300, seenAt: w.now() }));
  await w.engine.tick();
  const net = (c.payAmount * 9_900n) / 10_000n;
  await w.engine.ingestTunnelTransfer(c.id, move("0xflush1", PAYER, MERCHANT_ADDR, net));
  await w.engine.ingestTunnelTransfer(c.id, move("0xflush1", c.address, MERCHANT_ADDR, net, 300, { succeeded: false, logIndex: 5 }));
  await w.engine.ingestTunnelTransfer(c.id, move("0xflush1", c.address, MERCHANT_ADDR, net, 300, { canonical: false, logIndex: 6 }));
  await w.engine.tick();
  assert.equal((await w.engine.session(c.id))!.state, "converting");
});

test("paid in another token: the relayer converts it on the way, for at least the agreed amount", async () => {
  const w = await world({ tunnel: true });
  w.advance(25 * 3600_000);
  const c = await checkout(w, usdtArb.address);
  await w.engine.ingestDeposit("arbitrum", c.address, deposit({ txHash: "0xpay1", token: usdtArb.address, amount: c.payAmount, senders: [PAYER], depth: 300, seenAt: w.now() }));
  await w.engine.tick();
  const call = w.flushCalls[0]!;
  assert.equal(call.tokenIn.address, usdtArb.address);
  assert.equal(call.intent.token, usdcArb.address);
  const q = (await w.engine.session(c.id))!.quote!;
  assert.equal(call.minOut, q.minOut);
});

test("a checkout paid in the network's own coin never gets a forwarder, which could only pass tokens on", async () => {
  const w = await world({ tunnel: true, nativeDeposits: true });
  w.advance(25 * 3600_000);
  const c = await checkout(w, NATIVE);
  const s = (await w.engine.session(c.id))!;
  assert.equal(s.tunnel, undefined);
  assert.notEqual(c.address, tunnelAddr(s.ref));
});

test("switching from a token to the network's own coin never reuses the forwarder, and switching back does", async () => {
  const w = await world({ tunnel: true, nativeDeposits: true, allocate: () => "0x1111111111111111111111111111111111111111" });
  w.advance(25 * 3600_000);
  const c = await checkout(w);
  const s0 = (await w.engine.session(c.id))!;
  assert.equal(c.address, tunnelAddr(s0.ref));
  const eth = await w.engine.quote(c.token, { chain: "arbitrum", token: NATIVE, mode: "deposit" });
  assert.notEqual(eth.quote!.depositAddress, c.address, "ETH sent to a forwarder could never be moved");
  assert.equal((await w.engine.session(c.id))!.tunnel, undefined);
  const back = await w.engine.quote(c.token, { chain: "arbitrum", token: usdcArb.address, mode: "deposit" });
  assert.equal(back.quote!.depositAddress, c.address, "the same checkout always has the same forwarder");
});

test("a wallet payment waits out a just-added payout address, like a forwarder", async () => {
  const w = await world({ tunnel: true });
  const s = await w.engine.createSession(w.reg.apiKey, { amount_cents: 2_500, reference: "Order 7" }, "idem-wallet-wait");
  await assert.rejects(w.engine.quote(s.client_token, { chain: "arbitrum", token: usdcArb.address, mode: "wallet" }), /Send to an address instead/);
  const held = await w.engine.quote(s.client_token, { chain: "arbitrum", token: usdcArb.address, mode: "deposit" });
  assert.ok(held.quote?.depositAddress, "paying to an address still works; that money is held");
  w.advance(25 * 3600_000);
  const s2 = await w.engine.createSession(w.reg.apiKey, { amount_cents: 2_500, reference: "Order 8" }, "idem-wallet-ok");
  assert.equal((await w.engine.quote(s2.client_token, { chain: "arbitrum", token: usdcArb.address, mode: "wallet" })).state, "awaiting_payment");
});

test("the merchant can see the forwarder's details, in the session and in every webhook, to take back a wrong coin", async () => {
  const w = await world({ tunnel: true });
  w.advance(25 * 3600_000);
  const c = await checkout(w);
  const s = (await w.engine.session(c.id))!;
  assert.deepEqual(w.engine.forwarderOf(s), { chain: "arbitrum", address: c.address, factory: null, ref: s.ref, payout_address: MERCHANT_ADDR, token: usdcArb.address });
  await w.engine.ingestDeposit("arbitrum", c.address, deposit({ txHash: "0xpay9", token: usdcArb.address, amount: c.payAmount, senders: [PAYER], depth: 1, seenAt: w.now() }));
  await w.engine.tick();
  const hook = w.sent.map((x) => JSON.parse(x.body) as { data: { forwarder?: { ref: string } } }).find((e) => e.data.forwarder);
  assert.equal(hook?.data.forwarder?.ref, s.ref);
});

test("a conversion from an ordinary deposit address names that address and its key index for the signer", async () => {
  const w = await world({ allocate: () => "0x2222222222222222222222222222222222222222" });
  const s = await w.engine.createSession(w.reg.apiKey, { amount_cents: 12_900, reference: "Order 9" }, "idem-source");
  const q = await w.engine.quote(s.client_token, { chain: "arbitrum", token: usdtArb.address, mode: "deposit" });
  const at = q.quote!.depositAddress!;
  await w.engine.ingestDeposit("arbitrum", at, deposit({ txHash: "0xpay10", token: usdtArb.address, amount: BigInt(q.quote!.payAmount), senders: [PAYER], depth: 300, seenAt: w.now() }));
  await w.engine.tick();
  assert.equal(w.convertCalls.length, 1);
  assert.deepEqual(w.convertCalls[0]!.source, { address: at, index: 1 });
});

test("a payment held during the first day doesn't stop later checkouts from using the tunnel", async () => {
  const w = await world({ tunnel: true, forwardFails: true });
  const early = await checkout(w);
  await w.engine.ingestDeposit("arbitrum", early.address, deposit({ txHash: "0xearly", token: usdcArb.address, amount: early.payAmount, senders: [PAYER], depth: 300, seenAt: w.now() }));
  for (let i = 0; i < 3; i++) await w.engine.tick();
  w.advance(25 * 3600_000);
  for (let i = 0; i < 8; i++) await w.engine.tick();
  const c = await checkout(w);
  const s0 = (await w.engine.session(c.id))!;
  assert.equal(c.address, tunnelAddr(s0.ref), "the later checkout gets a forwarder");
  await w.engine.ingestDeposit("arbitrum", c.address, deposit({ txHash: "0xlater", token: usdcArb.address, amount: c.payAmount, senders: [PAYER], depth: 300, seenAt: w.now() }));
  for (let i = 0; i < 4; i++) await w.engine.tick();
  const s = (await w.engine.session(c.id))!;
  assert.equal(s.state, "converting", `state ${s.state}; notes ${s.notes.join(" | ")}`);
  assert.equal(w.flushCalls.length, 1);
  const e = (await w.engine.session(early.id))!;
  assert.equal(e.state, "converting", "the early one is collected from its own address first");
  assert.equal(w.collectCalls.length, 1);
  assert.equal(w.forwardCalls.length, 0, "and nothing is forwarded before that collection lands");
});

test("USDT paid to an address for a USDC merchant: the customer pays at par, the conversion may cost up to 0.3%", async () => {
  const w = await world({ tunnel: true });
  w.advance(25 * 3600_000);
  const c = await checkout(w, usdtArb.address);
  assert.equal(c.payAmount, 129_000_000n, "the customer pays exactly $129 in USDT");
  await w.engine.ingestDeposit("arbitrum", c.address, deposit({ txHash: "0xusdt", token: usdtArb.address, amount: c.payAmount, senders: [PAYER], depth: 300, seenAt: w.now() }));
  await w.engine.tick();
  assert.equal(w.flushCalls.length, 1);
  assert.equal(w.flushCalls[0]!.minOut, (129_000_000n * 9_970n) / 10_000n, "an exchange fee can't stop the order, a bad price still can");
});

test("a payment in the merchant's own coin on an ordinary deposit address is collected before anything is forwarded", async () => {
  const w = await world({ aged: true });
  const c = await w.engine.createSession(w.reg.apiKey, { amount_cents: 12_900, reference: "Order 77" }, "idem-collect-1");
  const v = await w.engine.quote(c.client_token, { chain: "arbitrum", token: usdcArb.address, mode: "deposit" });
  const address = v.quote!.depositAddress as string;
  const amount = BigInt(v.quote!.payAmount);
  await w.engine.ingestDeposit("arbitrum", address, deposit({ txHash: "0xpaid77", token: usdcArb.address, amount, senders: [PAYER], depth: 300, seenAt: w.now() }));
  for (let i = 0; i < 3; i++) await w.engine.tick();
  assert.equal(w.collectCalls.length, 1);
  assert.deepEqual(w.collectCalls[0]!.source, { address, index: 1 }, "the signer is told which deposit key to use");
  assert.equal(w.collectCalls[0]!.amount, amount);
  assert.equal(w.forwardCalls.length, 0, "no forward from the company wallet before the money is in it");

  // A transfer that isn't our collection counts for nothing.
  assert.equal(await w.engine.ingestConversionResult(c.id, { txHash: "0xsomeoneelse", outAmount: amount, depth: 300, canonical: true, succeeded: true }), false);
  await w.engine.ingestConversionResult(c.id, { txHash: "0xcollect1", outAmount: amount, depth: 300, canonical: true, succeeded: true });
  for (let i = 0; i < 3; i++) await w.engine.tick();
  assert.equal(w.forwardCalls.length, 1, "forwarded once the collection is confirmed");
  assert.equal(w.collectCalls.length, 1, "collected once");
});

test("the network's own coin, paid to an ordinary deposit address, is converted; with no known sender it's held for a person", async () => {
  let n = 0;
  const w = await world({ nativeDeposits: true, allocate: () => `0x${(0xabc000 + ++n).toString(16).padStart(40, "0")}` });
  const pay = async (senders: string[]) => {
    const s = await newCheckout(w);
    const q = await w.engine.quote(s.client_token, { chain: "arbitrum", token: NATIVE, mode: "deposit" });
    const addr = q.quote!.depositAddress!;
    await w.engine.ingestDeposit("arbitrum", addr, deposit({ txHash: `0x${String(n).padStart(64, "a")}`, token: NATIVE, amount: BigInt(q.quote!.payAmount), senders, depth: 300, seenAt: w.now() }));
    await w.engine.tick();
    return { s, state: (await w.engine.checkout(s.client_token)).state };
  };
  const traced = await pay([PAYER]);
  assert.equal(traced.state, "converting");
  assert.ok(w.signerCalls.some((c) => c.startsWith(`convert:convert:${traced.s.id}:`)), "the coin is swapped into the payout coin");
  const unknown = await pay([]);
  assert.equal(unknown.state, "held", "a payment that can't be screened is never paid on");
  assert.ok(!w.signerCalls.some((c) => c.includes(unknown.s.id)));
});
