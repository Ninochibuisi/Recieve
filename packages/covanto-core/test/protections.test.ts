import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  CHAIN_IDS,
  NATIVE,
  SETTLEMENT_ASSETS,
  TransitionError,
  aggregatePrice,
  allPublic,
  canForwardTo,
  checkWebhookUrl,
  chunkAddress,
  confirmationsFor,
  coverage,
  evaluateDeposit,
  evaluateWalletPayment,
  findVerified,
  isLookalike,
  isPublicIp,
  isSolanaAddress,
  isUtxoAddress,
  isValidPayoutAddress,
  nextWebhookAttempt,
  parityDeviationBps,
  paymentUri,
  planForward,
  reviewSettlementChange,
  sessionRef,
  settlementAsset,
  take,
  transition,
  type DepositTransfer,
} from "../src/index.js";

const now = new Date("2026-12-02T12:00:00Z");
const in15 = new Date(now.getTime() + 15 * 60_000);

/* ---------- coverage ---------- */

test("covers 13 networks and well over a hundred tokens", () => {
  const c = coverage();
  assert.equal(c.networks, 13);
  assert.ok(c.tokens > 140, `only ${c.tokens} tokens`);
  assert.equal(CHAIN_IDS.length, 13);
  for (const id of ["bitcoin", "solana", "litecoin", "dogecoin", "avalanche"] as const) assert.ok(findVerified(id, NATIVE), id);
  assert.equal(settlementAsset("solana", "USDC").address, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
  assert.equal(settlementAsset("arbitrum", "USDT").address, "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9");
  assert.ok(SETTLEMENT_ASSETS.every((s) => s.class === "usd-stable"));
});

test("bigger payments need deeper confirmation on Bitcoin-style chains", () => {
  assert.equal(confirmationsFor("bitcoin", 50_000), 2);
  assert.equal(confirmationsFor("bitcoin", 250_000), 3);
  assert.equal(confirmationsFor("bitcoin", 10_000_000), 6);
  assert.equal(confirmationsFor("dogecoin", 500_000), 40);
  assert.equal(confirmationsFor("arbitrum", 10_000_000), 240);
});

/* ---------- addresses ---------- */

function b58check(version: number, body: Buffer): string {
  const payload = Buffer.concat([Buffer.from([version]), body]);
  const sum = createHash("sha256").update(createHash("sha256").update(payload).digest()).digest().subarray(0, 4);
  let n = BigInt("0x" + Buffer.concat([payload, sum]).toString("hex"));
  const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let s = "";
  while (n > 0n) {
    s = A[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of payload) {
    if (b !== 0) break;
    s = "1" + s;
  }
  return s;
}
const H = Buffer.alloc(20, 7);

test("Bitcoin addresses: legacy, script, segwit v0 and taproot, with checksums (BIP-173, BIP-350 vectors)", () => {
  assert.ok(isUtxoAddress("bitcoin", "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa"));
  assert.ok(isUtxoAddress("bitcoin", "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy"));
  assert.ok(isUtxoAddress("bitcoin", "BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4"));
  assert.ok(isUtxoAddress("bitcoin", "bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3"));
  assert.ok(isUtxoAddress("bitcoin", "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0"));
  // taproot with the old bech32 checksum is invalid
  assert.ok(!isUtxoAddress("bitcoin", "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqh2y7hd"));
  // one character changed
  assert.ok(!isUtxoAddress("bitcoin", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5"));
  assert.ok(!isUtxoAddress("bitcoin", "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNb"));
  // mixed case is not allowed in bech32
  assert.ok(!isUtxoAddress("bitcoin", "bc1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4"));
});

test("Litecoin and Dogecoin addresses are checked by version byte as well as checksum", () => {
  assert.ok(isUtxoAddress("litecoin", b58check(0x30, H)));
  assert.ok(isUtxoAddress("litecoin", b58check(0x32, H)));
  assert.ok(isUtxoAddress("dogecoin", b58check(0x1e, H)));
  assert.ok(!isUtxoAddress("dogecoin", b58check(0x00, H)), "a Bitcoin address is not a Dogecoin address");
  assert.ok(!isUtxoAddress("litecoin", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4"));
});

test("Solana addresses decode to exactly 32 bytes, and payouts there need a test transfer", () => {
  assert.ok(isSolanaAddress("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"));
  assert.ok(!isSolanaAddress("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGG"));
  assert.ok(!isSolanaAddress("0OIl" + "1".repeat(40)));
  const dest = { chain: "solana" as const, token: settlementAsset("solana", "USDC").address, address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", confirmedAt: new Date(now.getTime() - 48 * 3600_000) };
  assert.ok(!canForwardTo(dest, now));
  assert.throws(() => planForward("sess_01HZXAMPLE", dest, 100n, 0, now), /test transfer/);
  assert.ok(canForwardTo({ ...dest, testTransferConfirmed: true }, now));
});

test("look-alike addresses are detected on every family", () => {
  const real = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
  const fake = "0x70997aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa79C8";
  assert.ok(isLookalike("arbitrum", real, fake));
  assert.ok(!isLookalike("arbitrum", real, real.toLowerCase()), "the same address is not a look-alike");
  assert.ok(!isLookalike("arbitrum", real, "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"));
  assert.ok(isLookalike("tron", "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t", "TR7NHzzzzzzzzzzzzzzzzzzzzzzzzzLj6t"));
  assert.ok(isLookalike("bitcoin", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", "bc1qw508zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzf3t4"));
  assert.deepEqual(chunkAddress("0x7099797"), ["0x70", "9979", "7"]);
});

test("a new payout address that looks like a known one is refused", () => {
  const cur = { chain: "arbitrum" as const, token: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", confirmedAt: now };
  assert.deepEqual(reviewSettlementChange(cur, "arbitrum", "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC", []), []);
  assert.ok(reviewSettlementChange(cur, "arbitrum", "0x7099797000000000000000000000000000dc79C8", []).includes("lookalike_of_known"));
  assert.ok(reviewSettlementChange(cur, "arbitrum", "0xnope", []).includes("invalid"));
  assert.ok(!isValidPayoutAddress("bitcoin", "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"));
});

/* ---------- fake deposits ---------- */

const usdt = settlementAsset("tron", "USDT");
const exp = { chain: "tron" as const, amountCents: 10_000, toleranceCents: 100, expiresAt: in15 };
const HOT = "TPxHkrhCkT8gqx6k6MsVK6UvpFJuhKkkv9";
const ctx = { flaggedSenders: new Set<string>(), stableAtParity: () => true, trusted: [HOT], dustCents: 100 };
const dep = (over: Partial<DepositTransfer> = {}): DepositTransfer => ({
  txHash: "t1",
  logIndex: 0,
  token: usdt.address,
  amount: 100_000_000n,
  senders: ["TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf"],
  depth: 25,
  canonical: true,
  succeeded: true,
  seenAt: now,
  ...over,
});

test("a transfer whose inner call failed is never credited (fake deposit)", () => {
  const r = evaluateDeposit(exp, [dep({ succeeded: false })], now, ctx);
  assert.equal(r.status, "awaiting");
  assert.equal(r.rejected[0]?.reason, "failed");
});

test("a token named USDT at another contract is not USDT", () => {
  const r = evaluateDeposit(exp, [dep({ token: "TXLAQ63Xg1NAzckPwKHvzw7CSEmLMEqcdj" })], now, ctx);
  assert.equal(r.status, "awaiting");
  assert.equal(r.unsupported.length, 1);
});

test("dust and transfers from look-alikes of our own wallets are set aside (address poisoning)", () => {
  const dust = evaluateDeposit(exp, [dep({ amount: 10_000n })], now, ctx);
  assert.equal(dust.rejected[0]?.reason, "dust");
  const poison = evaluateDeposit(exp, [dep({ senders: ["TPxHkzzzzzzzzzzzzzzzzzzzzzzzzzkkv9"] })], now, ctx);
  assert.equal(poison.status, "awaiting");
  assert.equal(poison.rejected[0]?.reason, "lookalike_sender");
});

test("a flagged sender among several inputs holds the whole transfer", () => {
  const r = evaluateDeposit(exp, [dep({ senders: ["TA", "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf"] })], now, { ...ctx, flaggedSenders: new Set(["TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf"]) });
  assert.equal(r.status, "held");
});

test("progress reports the depth reached and the depth needed", () => {
  const r = evaluateDeposit(exp, [dep({ depth: 7 })], now, ctx);
  assert.equal(r.status, "seen");
  assert.equal(r.pendingDepth, 7);
  assert.equal(r.requiredConfirmations, 20);
});

test("a reverted router transaction is ignored even if its log looks right", () => {
  const r = evaluateWalletPayment(
    { chain: "base", router: "0x5FbDB2315678afecb367f032d93F642f64180aa3", ref: sessionRef("sess_01HZXAMPLE"), merchant: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", merchantAmount: 1n, feeAmount: 0n, expiresAt: in15 },
    [{ chain: "base", emitter: "0x5FbDB2315678afecb367f032d93F642f64180aa3", ref: sessionRef("sess_01HZXAMPLE"), payer: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC", merchant: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", merchantAmount: 1n, feeAmount: 0n, txHash: "0x1", logIndex: 0, depth: 99, canonical: true, succeeded: false }],
    now,
  );
  assert.equal(r.status, "awaiting");
  assert.equal(r.ignored[0]?.reason, "failed_tx");
});

/* ---------- payment links ---------- */

test("payment links carry the exact amount in each wallet standard", () => {
  const usdc = settlementAsset("base", "USDC");
  assert.equal(
    paymentUri({ token: usdc, to: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", amount: 129_000_000n }),
    "ethereum:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913@8453/transfer?address=0x70997970C51812dc3A010C7d01b50e0d17dc79C8&uint256=129000000",
  );
  assert.equal(paymentUri({ token: findVerified("arbitrum", NATIVE)!, to: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", amount: 43_215_000_000_000_000n }), "ethereum:0x70997970C51812dc3A010C7d01b50e0d17dc79C8@42161?value=43215000000000000");
  assert.equal(paymentUri({ token: findVerified("bitcoin", NATIVE)!, to: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", amount: 143_334n }), "bitcoin:bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4?amount=0.00143334");
  const sol = paymentUri({ token: settlementAsset("solana", "USDC"), to: "So11111111111111111111111111111111111111112", amount: 129_500_000n, reference: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" });
  assert.equal(sol, "solana:So11111111111111111111111111111111111111112?amount=129.5&spl-token=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v&reference=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
  assert.equal(paymentUri({ token: usdt, to: HOT, amount: 1n }), null, "Tron has no link standard; the QR holds the address");
});

/* ---------- prices ---------- */

test("prices need two fresh sources that agree, and use the median", () => {
  const p = (source: string, usd: number, ageS = 5) => ({ source, microUsd: BigInt(usd * 1e6), at: new Date(now.getTime() - ageS * 1000) });
  const ok = aggregatePrice([p("a", 3000), p("b", 3003), p("c", 2999)], now);
  assert.deepEqual(ok.ok && ok.microUsd, 3_000_000_000n);
  assert.deepEqual(aggregatePrice([p("a", 3000)], now), { ok: false, reason: "not_enough_sources" });
  assert.deepEqual(aggregatePrice([p("a", 3000), p("b", 3000, 600)], now), { ok: false, reason: "not_enough_sources" }, "stale sources don't count");
  assert.deepEqual(aggregatePrice([p("a", 3000), p("b", 3300)], now), { ok: false, reason: "sources_disagree" }, "one manipulated source blocks pricing");
  assert.equal(parityDeviationBps(998_500n), -15);
});

/* ---------- webhooks ---------- */

test("webhook URLs must be public HTTPS host names", () => {
  assert.ok(checkWebhookUrl("https://shop.example.com/hooks/covanto").ok);
  for (const bad of [
    "http://shop.example.com/hook",
    "https://169.254.169.254/latest/meta-data",
    "https://[::1]/x",
    "https://localhost/x",
    "https://metadata.google.internal/x",
    "https://2130706433/x",
    "https://user:pw@shop.example.com/x",
    "https://shop.example.com:8443/x",
    "https://intranet/x",
  ])
    assert.equal(checkWebhookUrl(bad).ok, false, bad);
});

test("resolved webhook IPs must all be public (blocks DNS rebinding to metadata and internal ranges)", () => {
  for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) assert.ok(isPublicIp(ip), ip);
  for (const ip of ["169.254.169.254", "10.1.2.3", "172.20.0.1", "192.168.1.1", "127.0.0.1", "100.64.0.1", "0.0.0.0", "::1", "fd00:ec2::254", "fe80::1", "::ffff:169.254.169.254", "255.255.255.255"])
    assert.ok(!isPublicIp(ip), ip);
  assert.ok(!allPublic(["8.8.8.8", "10.0.0.1"]));
  assert.ok(!allPublic([]));
});

test("webhook retries back off for about three days, then stop", () => {
  const first = nextWebhookAttempt(1, now, 0)!;
  assert.equal(first.getTime() - now.getTime(), 60_000);
  assert.equal(nextWebhookAttempt(10, now, 1)!.getTime() - now.getTime(), Math.round(1440 * 60_000 * 1.2));
  assert.equal(nextWebhookAttempt(11, now, 0), null);
});

/* ---------- rate limits and lifecycle ---------- */

test("rate limits allow a burst, then refill over time", () => {
  const limit = { burst: 2, perSecond: 1 };
  let r = take(undefined, limit, 0);
  r = take(r.bucket, limit, 0);
  const blocked = take(r.bucket, limit, 0);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterMs, 1000);
  assert.equal(take(blocked.bucket, limit, 1000).allowed, true);
});

test("the session state machine refuses impossible moves and never loses a late payment", () => {
  assert.equal(transition("open", "quote_issued"), "awaiting_payment");
  assert.equal(transition("expired", "payment_confirmed"), "paid");
  assert.equal(transition("paid", "settled_direct"), "settled");
  assert.throws(() => transition("settled", "payment_seen"), TransitionError);
  assert.throws(() => transition("awaiting_payment", "forward_confirmed"), TransitionError);
});
