/**
 * Tunnel payments: the customer pays a one-time forwarder address whose
 * contract can only pay the merchant. Recieve only asks its relayer to push
 * the money on, and counts it settled from the chain's own transfers.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { NATIVE, findVerified, type ChainTransfer } from "@recieve/core";
import { MERCHANT_ADDR, deposit, tunnelAddr, usdcArb, world } from "./helpers.js";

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
  assert.equal(w.convertCalls.length + w.forwardCalls.length, 0, "Recieve's own wallets are never used");

  const net = (c.payAmount * 9_950n) / 10_000n;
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
  assert.equal(BigInt(settled.data.fee) * 10_000n / c.payAmount, 50n, "the fee is 0.5%");
});

test("a transfer that didn't come out of this checkout's forwarder, or failed, settles nothing", async () => {
  const w = await world({ tunnel: true });
  w.advance(25 * 3600_000);
  const c = await checkout(w);
  await w.engine.ingestDeposit("arbitrum", c.address, deposit({ txHash: "0xpay1", token: usdcArb.address, amount: c.payAmount, senders: [PAYER], depth: 300, seenAt: w.now() }));
  await w.engine.tick();
  const net = (c.payAmount * 9_950n) / 10_000n;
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
  const w = await world({ tunnel: true });
  w.advance(25 * 3600_000);
  const c = await checkout(w, NATIVE);
  const s = (await w.engine.session(c.id))!;
  assert.equal(s.tunnel, undefined);
  assert.notEqual(c.address, tunnelAddr(s.ref));
});
