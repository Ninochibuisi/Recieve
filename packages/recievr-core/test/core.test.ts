import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CHAINS,
  NATIVE,
  SETTLEMENT_ASSETS,
  VERIFIED_TOKENS,
  assessToken,
  buildQuote,
  canForwardTo,
  centsToUnits,
  checkIdempotency,
  evaluateDeposit,
  evaluateForward,
  evaluateWalletPayment,
  findVerified,
  formatUnits,
  frameAncestors,
  isEvmAddress,
  isTronAddress,
  isValidPayoutAddress,
  issueApiKey,
  newClientToken,
  hashClientToken,
  normalizeOrigin,
  parseApiKey,
  parseUnits,
  planForward,
  requestFingerprint,
  requiredSettlement,
  sessionRef,
  settlementAsset,
  signWebhook,
  splitFee,
  toChecksumAddress,
  unitsToCentsFloor,
  verifyApiKey,
  verifyWebhook,
  type ChainTransfer,
  type DepositTransfer,
  type RouterPaidEvent,
  type TokenFacts,
  type WalletExpectation,
} from "../src/index.js";

const now = new Date("2026-12-02T12:00:00Z");
const in15 = new Date(now.getTime() + 15 * 60_000);
const later = new Date(now.getTime() + 60 * 60_000);

/* ---------- catalog and addresses ---------- */

test("every verified EVM token address carries a valid checksum", () => {
  for (const tok of VERIFIED_TOKENS) {
    if (tok.address === NATIVE) continue;
    const fam = CHAINS[tok.chain].family;
    if (fam === "evm") assert.ok(isEvmAddress(tok.address), `${tok.symbol} on ${tok.chain}`);
    else if (fam === "tron") assert.ok(isTronAddress(tok.address), `${tok.symbol} on ${tok.chain}`);
    else assert.ok(fam === "solana", `${tok.symbol} on ${tok.chain}: tokens only on EVM, Tron and Solana`);
  }
});

test("settlement assets are dollar stablecoins, including USDC on Arbitrum", () => {
  assert.ok(SETTLEMENT_ASSETS.every((s) => s.class === "usd-stable"));
  assert.ok(SETTLEMENT_ASSETS.length >= 12);
  assert.equal(settlementAsset("arbitrum", "USDC").address, "0xaf88d065e77c8cC2239327C5EDb3A432268e5831");
  assert.throws(() => settlementAsset("arbitrum", "ARB"));
});

test("EIP-55 checksums are enforced for typed addresses", () => {
  const good = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
  assert.equal(toChecksumAddress(good.toLowerCase()), good);
  assert.ok(isEvmAddress(good));
  // one letter's case flipped: a typo the checksum catches
  assert.ok(!isEvmAddress("0xAf88d065e77c8cC2239327C5EDb3A432268e5831"));
  // no checksum: fine from chain data, refused when a person typed it
  assert.ok(isEvmAddress(good.toLowerCase(), false));
  assert.ok(!isEvmAddress(good.toLowerCase(), true));
  assert.ok(!isValidPayoutAddress("arbitrum", "0x0000000000000000000000000000000000000000"));
});

test("Tron addresses must pass base58check", () => {
  assert.ok(isTronAddress("TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t"));
  assert.ok(!isTronAddress("TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6u"));
  assert.ok(!isTronAddress("0xaf88d065e77c8cC2239327C5EDb3A432268e5831"));
});

test("verified lookup ignores EVM address case", () => {
  assert.equal(findVerified("arbitrum", "0xAF88D065E77C8CC2239327C5EDB3A432268E5831")?.symbol, "USDC");
  assert.equal(findVerified("arbitrum", "0x0000000000000000000000000000000000000001"), undefined);
});

/* ---------- amounts ---------- */

test("amounts stay in integers and round in the merchant's favour", () => {
  assert.equal(centsToUnits(12_345, 6), 123_450_000n);
  assert.equal(centsToUnits(100, 18), 10n ** 18n);
  assert.equal(unitsToCentsFloor(1_239_999n, 6), 123);
  assert.equal(parseUnits("12.5", 6), 12_500_000n);
  assert.throws(() => parseUnits("1.0000001", 6));
  assert.throws(() => parseUnits("1e5", 6));
  // display rounds up so the customer is never told to send too little
  assert.equal(formatUnits(1_000_000_000_000_000_001n, 18, 6), "1.000001");
  assert.equal(formatUnits(12_500_000n, 6), "12.5");
});

/* ---------- token policy ---------- */

const usdcArb = settlementAsset("arbitrum", "USDC");
const arb = findVerified("arbitrum", "0x912CE59144191C1204E64559FE8253a0e49E6548")!;
const facts = (over: Partial<TokenFacts> = {}): TokenFacts => ({
  token: arb,
  verified: true,
  blocklisted: false,
  feeOnTransfer: false,
  rebasing: false,
  agreeingPriceSources: 3,
  liquidityCents: 10_000_000_000,
  ...over,
});
const unknownToken = { chain: "arbitrum" as const, address: "0x1111111111111111111111111111111111111111", symbol: "XYZ", name: "XYZ", decimals: 18, class: "major" as const };

test("verified tokens pass, unverified tokens need depth and agreeing prices", () => {
  assert.deepEqual(assessToken(facts(), "deposit", 10_000), { ok: true });
  const thin = assessToken(facts({ token: unknownToken, verified: false, liquidityCents: 1_000_000, agreeingPriceSources: 1 }), "wallet", 10_000);
  assert.deepEqual(thin, { ok: false, reasons: ["too_few_price_sources", "not_enough_liquidity"] });
  assert.deepEqual(assessToken(facts({ token: unknownToken, verified: false }), "wallet", 10_000), { ok: true });
});

test("a test-network coin is refused live, even with deep markets and prices", () => {
  const fake = { ...unknownToken, address: "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d", symbol: "USDC", class: "usd-stable" as const };
  const r = assessToken(facts({ token: fake, verified: false, parityDeviationBps: 0 }), "wallet", 10_000);
  assert.deepEqual(r, { ok: false, reasons: ["test_network_coin"] });
});

test("unverified tokens are never accepted into deposit addresses", () => {
  const r = assessToken(facts({ token: unknownToken, verified: false }), "deposit", 10_000);
  assert.deepEqual(r, { ok: false, reasons: ["not_verified_for_deposit"] });
});

test("blocklisted, fee-on-transfer and off-parity tokens are refused", () => {
  assert.equal(assessToken(facts({ blocklisted: true }), "wallet", 100).ok, false);
  assert.equal(assessToken(facts({ feeOnTransfer: true }), "wallet", 100).ok, false);
  assert.equal(assessToken(facts({ token: usdcArb, parityDeviationBps: 120 }), "wallet", 100).ok, false);
  assert.equal(assessToken(facts({ token: usdcArb }), "wallet", 100).ok, false, "a stablecoin with no parity reading is refused");
  assert.equal(assessToken(facts({ token: usdcArb, parityDeviationBps: -10 }), "wallet", 100).ok, true);
});

/* ---------- quotes ---------- */

const weth = findVerified("arbitrum", "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1")!;

test("paying in the settlement asset needs no conversion", () => {
  const r = buildQuote({ payToken: usdcArb, settlementToken: usdcArb, requiredOut: 50_000_000n, slippageBps: 50, maxPriceImpactBps: 100, ttlSeconds: 900, now });
  assert.ok(r.ok);
  assert.equal(r.quote.payAmount, 50_000_000n);
  assert.equal(r.quote.direct, true);
});

test("a conversion quote scales the route and adds the slippage buffer, rounded up", () => {
  // 1 WETH -> 3000 USDC. Need 50 USDC with 0.5% buffer.
  const route = { amountIn: 10n ** 18n, expectedOut: 3_000_000_000n, priceImpactBps: 5, crossChain: false, validUntil: in15 };
  const r = buildQuote({ payToken: weth, settlementToken: usdcArb, requiredOut: 50_000_000n, route, slippageBps: 50, maxPriceImpactBps: 100, ttlSeconds: 600, now });
  assert.ok(r.ok);
  // 50/3000 ETH * 1.005 = 0.01675 ETH
  assert.equal(r.quote.payAmount, 16_750_000_000_000_000n);
  assert.equal(r.quote.minOut, 50_000_000n);
  assert.equal(r.quote.expiresAt.getTime(), now.getTime() + 600_000);
});

test("quotes refuse expired routes and heavy price impact", () => {
  const base = { payToken: weth, settlementToken: usdcArb, requiredOut: 1n, slippageBps: 50, maxPriceImpactBps: 100, ttlSeconds: 600, now };
  assert.deepEqual(buildQuote({ ...base, route: { amountIn: 1n, expectedOut: 1n, priceImpactBps: 5, crossChain: false, validUntil: now } }), { ok: false, reason: "route_expired" });
  assert.deepEqual(buildQuote({ ...base, route: { amountIn: 1n, expectedOut: 1n, priceImpactBps: 300, crossChain: false, validUntil: in15 } }), { ok: false, reason: "price_impact_too_high" });
  assert.deepEqual(buildQuote(base), { ok: false, reason: "no_route" });
});

test("the fee is taken from settlement and rounded down", () => {
  assert.deepEqual(splitFee(100_000_001n, 50), { gross: 100_000_001n, fee: 500_000n, merchant: 99_500_001n });
  assert.equal(requiredSettlement(2_500, usdcArb), 25_000_000n);
});

/* ---------- wallet mode ---------- */

const ROUTER = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const MERCHANT = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const ref = sessionRef("sess_01HZXAMPLE");
const walletExp: WalletExpectation = { chain: "arbitrum", router: ROUTER, ref, merchant: MERCHANT, token: usdcArb.address, merchantAmount: 99_500_000n, feeAmount: 500_000n, expiresAt: in15 };
const paid = (over: Partial<RouterPaidEvent> = {}): RouterPaidEvent => ({
  chain: "arbitrum",
  emitter: ROUTER,
  ref,
  payer: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
  merchant: MERCHANT,
  token: usdcArb.address,
  merchantAmount: 99_500_000n,
  feeAmount: 500_000n,
  txHash: "0xaa",
  logIndex: 3,
  depth: 300,
  canonical: true,
  succeeded: true,
  ...over,
});

test("session references are 32 bytes and distinct per session", () => {
  assert.match(ref, /^0x[0-9a-f]{64}$/);
  assert.notEqual(ref, sessionRef("sess_01HZXAMPLF"));
  assert.throws(() => sessionRef("x"));
});

test("a wallet payment counts only from the real router at depth", () => {
  assert.equal(evaluateWalletPayment(walletExp, [], now).status, "awaiting");
  assert.equal(evaluateWalletPayment(walletExp, [paid({ depth: 10 })], now).status, "confirming");
  const ok = evaluateWalletPayment(walletExp, [paid()], now);
  assert.equal(ok.status, "paid");
  assert.equal(ok.payment?.txHash, "0xaa");
});

test("look-alike events from another contract are ignored", () => {
  const fake = evaluateWalletPayment(walletExp, [paid({ emitter: "0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0" })], now);
  assert.equal(fake.status, "awaiting");
  assert.equal(fake.ignored[0]?.reason, "wrong_emitter");
});

test("wrong merchant, wrong reference, wrong token and short amounts never settle", () => {
  for (const [over, reason] of [
    [{ merchant: "0x90F79bf6EB2c4f870365E785982E1f101E93b906" }, "wrong_merchant"],
    [{ ref: sessionRef("sess_someoneelse") }, "wrong_reference"],
    [{ token: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9" }, "wrong_token"],
    [{ merchantAmount: 99_499_999n }, "short"],
  ] as const) {
    const r = evaluateWalletPayment(walletExp, [paid(over)], now);
    assert.equal(r.status, "awaiting");
    assert.equal(r.ignored[0]?.reason, reason);
  }
});

test("a second payment for the same session is flagged for refund, replays are not", () => {
  const r = evaluateWalletPayment(walletExp, [paid(), paid(), paid({ txHash: "0xbb" })], now);
  assert.equal(r.status, "paid");
  assert.equal(r.duplicates.length, 1);
  assert.equal(r.duplicates[0]?.txHash, "0xbb");
});

test("a reorged wallet payment is reported, and expiry applies only with nothing seen", () => {
  assert.equal(evaluateWalletPayment(walletExp, [paid({ canonical: false })], now, "paid").status, "reorged");
  assert.equal(evaluateWalletPayment(walletExp, [], later).status, "expired");
  assert.equal(evaluateWalletPayment(walletExp, [paid({ depth: 3 })], later).status, "confirming");
});

/* ---------- deposit mode ---------- */

const usdtTron = settlementAsset("tron", "USDT");
const depositExp = { chain: "tron" as const, amountCents: 10_000, toleranceCents: 100, expiresAt: in15 };
const ctx = { flaggedSenders: new Set<string>(), stableAtParity: () => true };
const dep = (over: Partial<DepositTransfer> = {}): DepositTransfer => ({
  txHash: "t1",
  logIndex: 0,
  token: usdtTron.address,
  amount: 100_000_000n,
  senders: ["TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf"],
  depth: 25,
  canonical: true,
  succeeded: true,
  seenAt: now,
  ...over,
});

test("stablecoin deposits settle at confirmation depth with tolerance", () => {
  assert.equal(evaluateDeposit(depositExp, [], now, ctx).status, "awaiting");
  assert.equal(evaluateDeposit(depositExp, [dep({ depth: 2 })], now, ctx).status, "seen");
  assert.equal(evaluateDeposit(depositExp, [dep({ amount: 99_500_000n })], now, ctx).status, "paid");
  const over = evaluateDeposit(depositExp, [dep({ amount: 125_000_000n })], now, ctx);
  assert.equal(over.overpaidCents, 2_500);
});

test("deposits of unlisted tokens are set aside, never counted", () => {
  const r = evaluateDeposit(depositExp, [dep({ token: "TLa2f6VPqDgRE67v1736s7bJ8Ray5wYjU7" })], later, ctx);
  assert.equal(r.status, "expired");
  assert.equal(r.unsupported.length, 1);
});

test("funds from flagged senders are held", () => {
  const r = evaluateDeposit(depositExp, [dep()], now, { ...ctx, flaggedSenders: new Set(["TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf"]) });
  assert.equal(r.status, "held");
  assert.equal(r.valuedCents, 0);
});

test("volatile deposits use the locked quote inside its window and wait for conversion outside it", () => {
  const q = { token: NATIVE, payAmount: 400_000_000n, expiresAt: in15 }; // 400 TRX for $100
  const exp = { ...depositExp, quote: q };
  assert.equal(evaluateDeposit(exp, [dep({ token: NATIVE, amount: 400_000_000n })], now, ctx).status, "paid");
  const late = evaluateDeposit(exp, [dep({ token: NATIVE, amount: 400_000_000n, seenAt: later })], later, ctx);
  assert.equal(late.status, "pending_conversion");
  assert.equal(late.unpriced.length, 1);
});

test("an off-parity stablecoin is not valued at a dollar", () => {
  const r = evaluateDeposit(depositExp, [dep()], now, { ...ctx, stableAtParity: () => false });
  assert.equal(r.status, "pending_conversion");
});

test("a paid deposit that loses a transfer to a reorg is flagged", () => {
  assert.equal(evaluateDeposit(depositExp, [dep({ canonical: false })], now, ctx, "paid").status, "reorged");
});

/* ---------- forwarding ---------- */

const dest = { chain: "arbitrum" as const, token: usdcArb.address, address: MERCHANT, confirmedAt: new Date(now.getTime() - 25 * 3600_000) };
const HOT = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65";

test("a settlement address is locked for 24 hours after it is set", () => {
  assert.ok(canForwardTo(dest, now));
  const fresh = { ...dest, confirmedAt: new Date(now.getTime() - 3600_000) };
  assert.ok(!canForwardTo(fresh, now));
  assert.throws(() => planForward("sess_01HZXAMPLE", fresh, 100n, 50, now), /locked/);
});

test("a forward settles only on our own broadcast transfer at depth", () => {
  const plan = planForward("sess_01HZXAMPLE", dest, 100_000_000n, 50, now);
  assert.equal(plan.merchantAmount, 99_500_000n);
  const tr = (over: Partial<ChainTransfer> = {}): ChainTransfer => ({ chain: "arbitrum", txHash: "0xf1", logIndex: 0, token: usdcArb.address, from: HOT, to: MERCHANT, amount: 99_500_000n, depth: 500, canonical: true, succeeded: true, ...over });
  assert.equal(evaluateForward(plan, HOT, ["0xf1"], [tr()]), "settled");
  assert.equal(evaluateForward(plan, HOT, ["0xf1"], [tr({ depth: 5 })]), "confirming");
  assert.equal(evaluateForward(plan, HOT, [], [tr()]), "pending", "someone else's transfer to the merchant does not count");
  assert.equal(evaluateForward(plan, HOT, ["0xf1"], [tr({ from: MERCHANT })]), "pending");
  assert.equal(evaluateForward(plan, HOT, ["0xf1"], [tr({ amount: 1n })]), "pending");
});

/* ---------- security ---------- */

test("webhook signatures verify, reject tampering and stale replays, and allow rotation", () => {
  const body = JSON.stringify({ type: "checkout.session.completed", id: "evt_1" });
  const t = 1_800_000_000;
  const header = signWebhook("whsec_new", body, t);
  assert.deepEqual(verifyWebhook(["whsec_old", "whsec_new"], header, body, t + 10), { ok: true, timestamp: t });
  assert.deepEqual(verifyWebhook(["whsec_new"], header, body + " ", t), { ok: false, reason: "bad_signature" });
  assert.deepEqual(verifyWebhook(["whsec_new"], header, body, t + 301), { ok: false, reason: "stale" });
  assert.deepEqual(verifyWebhook(["whsec_new"], "v1=abc", body, t), { ok: false, reason: "malformed" });
});

test("API keys are stored as a peppered hash and revocable", () => {
  const pepper = "p".repeat(32);
  const k = issueApiKey("secret", "live", pepper);
  assert.match(k.plaintext, /^rcsk_live_/);
  assert.ok(!k.hash.includes(parseApiKey(k.plaintext)!.secret));
  assert.ok(verifyApiKey(k.plaintext, { hash: k.hash }, pepper));
  assert.ok(!verifyApiKey(k.plaintext, { hash: k.hash }, "q".repeat(32)));
  assert.ok(!verifyApiKey(k.plaintext, { hash: k.hash, revokedAt: now }, pepper));
  const tampered = k.plaintext.slice(0, -1) + (k.plaintext.endsWith("A") ? "B" : "A"); // always a different key
  assert.ok(!verifyApiKey(tampered, { hash: k.hash }, pepper));
});

test("client tokens are random and only their hash is kept", () => {
  const a = newClientToken();
  assert.notEqual(a.token, newClientToken().token);
  assert.equal(hashClientToken(a.token), a.hash);
});

test("idempotency replays the same request and refuses a different one", () => {
  const f1 = requestFingerprint("post", "/v1/sessions", { amount_cents: 100, reference: "o1" });
  const f2 = requestFingerprint("POST", "/v1/sessions", { reference: "o1", amount_cents: 100 });
  assert.equal(f1, f2, "key order does not matter");
  assert.deepEqual(checkIdempotency({ fingerprint: f1, response: { id: "s" } }, f2), { kind: "replay", response: { id: "s" } });
  assert.deepEqual(checkIdempotency({ fingerprint: f1, response: {} }, requestFingerprint("POST", "/v1/sessions", { amount_cents: 101, reference: "o1" })), { kind: "conflict" });
});

test("embed origins must be exact HTTPS origins", () => {
  assert.equal(normalizeOrigin("https://shop.example.com", false), "https://shop.example.com");
  assert.equal(normalizeOrigin("https://shop.example.com/path", false), null);
  assert.equal(normalizeOrigin("http://shop.example.com", false), null);
  assert.equal(normalizeOrigin("http://localhost:5173", true), "http://localhost:5173");
  assert.equal(normalizeOrigin("http://localhost:5173", false), null);
  assert.equal(frameAncestors([]), "frame-ancestors 'none'");
});

test("embed messages are parsed strictly", async () => {
  const { parseEmbedMessage } = await import("../src/embed-protocol.js");
  assert.deepEqual(parseEmbedMessage({ source: "recievr-checkout", type: "completed", sessionId: "sess_01HZXAMPLE" }), { source: "recievr-checkout", type: "completed", sessionId: "sess_01HZXAMPLE" });
  assert.equal(parseEmbedMessage({ source: "recievr-checkout", type: "eval", sessionId: "sess_01HZXAMPLE" }), null);
  assert.equal(parseEmbedMessage({ source: "other", type: "completed", sessionId: "sess_01HZXAMPLE" }), null);
  assert.equal(parseEmbedMessage({ source: "recievr-checkout", type: "resize", sessionId: "sess_01HZXAMPLE", height: 1e9 }), null);
  assert.equal(parseEmbedMessage("completed"), null);
});
