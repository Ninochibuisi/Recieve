import assert from "node:assert/strict";
import { test } from "node:test";
import { harness } from "./harness.js";

test("receiving: a merchant creates a session, the customer loads the checkout and gets a quote", async () => {
  const h = await harness();
  const m = await h.merchant();
  const s = await h.session(m.api_key);
  const view = await h.app.inject({ method: "GET", url: "/v1/checkout", headers: { "x-checkout-token": s.client_token } });
  assert.equal(view.statusCode, 200);
  const v = view.json();
  assert.equal(v.merchantName, "Northwind Audio");
  assert.equal(v.amountCents, 12_900);
  assert.ok(v.options.length > 10);
  assert.ok(v.options.every((o: { modes: string[] }) => o.modes.length > 0));

  const q = await h.app.inject({ method: "POST", url: "/v1/checkout/quote", headers: { "x-checkout-token": s.client_token }, payload: { option_id: "arbitrum:0x912CE59144191C1204E64559FE8253a0e49E6548", mode: "deposit" } });
  assert.equal(q.statusCode, 200, q.body);
  const quote = q.json();
  assert.equal(quote.option.symbol, "ARB");
  assert.match(quote.depositAddress, /^0x[0-9a-fA-F]{40}$/);
  assert.equal(quote.bufferBps, 50);
  // $129 at $0.12 per ARB with 0.5% buffer, rounded up
  assert.equal(quote.payAmount, "1080375000000000000000");

  const st = await h.app.inject({ method: "GET", url: "/v1/checkout/status", headers: { "x-checkout-token": s.client_token } });
  assert.deepEqual(st.json(), { state: "awaiting_payment", progress: { step: "awaiting" } });

  const read = await h.app.inject({ method: "GET", url: `/v1/sessions/${s.id}`, headers: { authorization: `Bearer ${m.api_key}` } });
  assert.equal(read.json().state, "awaiting_payment");
});

test("sending: destinations, balance, payouts and approval over HTTP", async () => {
  const h = await h_();
  const { app, m } = h;
  const auth = { authorization: `Bearer ${m.api_key}` };
  const d = await app.inject({ method: "POST", url: "/v1/payout-destinations", headers: auth, payload: { chain: "arbitrum", symbol: "USDC", address: "0x90F79bf6EB2c4f870365E785982E1f101E93b906", label: "Treasury" } });
  assert.equal(d.statusCode, 201, d.body);
  const top = await app.inject({ method: "POST", url: "/v1/top-up-addresses", headers: auth, payload: { chain: "arbitrum" } });
  assert.equal(top.statusCode, 201);
  await h.h.payouts.ingestTopUp("arbitrum", top.json().address, { txHash: "0xt", logIndex: 0, token: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", amount: 5_000_000_000n, senders: ["0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"], depth: 999, canonical: true, succeeded: true, seenAt: new Date() });
  const bal = await app.inject({ method: "GET", url: "/v1/balance", headers: auth });
  assert.equal(bal.json().data[0].available, "5000000000");
  h.h.advance(25 * 3600_000);
  const p = await app.inject({ method: "POST", url: "/v1/payouts", headers: { ...auth, "idempotency-key": "payout-0001" }, payload: { destination_id: d.json().id, amount: "1500", reference: "Supplier" } });
  assert.equal(p.statusCode, 201, p.body);
  assert.equal(p.json().status, "pending_approval");
  const key = await app.inject({ method: "POST", url: "/v1/approval-key", headers: auth });
  const ok = await app.inject({ method: "POST", url: `/v1/payouts/${p.json().id}/approve`, headers: { ...auth, "x-approval-key": key.json().approval_key } });
  assert.equal(ok.json().status, "queued");
});

async function h_() {
  const h = await harness();
  const m = await h.merchant();
  return { h, app: h.app, m };
}

test("receiving: a short stablecoin payment shows what arrived and offers a top-up to the same address", async () => {
  const h = await harness();
  const m = await h.merchant();
  const s = await h.session(m.api_key);
  const usdc = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
  const q = await h.app.inject({ method: "POST", url: "/v1/checkout/quote", headers: { "x-checkout-token": s.client_token }, payload: { option_id: `arbitrum:${usdc}`, mode: "deposit" } });
  assert.equal(q.statusCode, 200, q.body);
  const address = q.json().depositAddress as string;
  await h.engine.ingestDeposit("arbitrum", address, { txHash: "0xshort", logIndex: 0, token: usdc, amount: 120_000_000n, senders: ["0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"], depth: 400, canonical: true, succeeded: true, seenAt: new Date() });
  h.advance(2 * 3600_000);
  await h.engine.tick();
  const st = await h.app.inject({ method: "GET", url: "/v1/checkout/status", headers: { "x-checkout-token": s.client_token } });
  assert.deepEqual(st.json(), { state: "underpaid", progress: { step: "underpaid", receivedCents: 12_000, missingCents: 900, topUp: { address, symbol: "USDC", chainName: "Arbitrum" } } });
});

test("receiving: every checkout gets its own address, and only allowed networks are offered", async () => {
  const h = await harness();
  const m = await h.merchant();
  const usdc = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
  const seen = new Set<string>();
  for (let i = 0; i < 5; i++) {
    const s = await h.session(m.api_key);
    const q = await h.app.inject({ method: "POST", url: "/v1/checkout/quote", headers: { "x-checkout-token": s.client_token }, payload: { option_id: `arbitrum:${usdc}`, mode: "deposit" } });
    const body = q.json();
    assert.ok(body.addressExpiresAt > Date.now(), "the page is told when the address stops working");
    seen.add(body.depositAddress);
  }
  assert.equal(seen.size, 5, "no address is ever handed out twice");

  const s = await h.session(m.api_key);
  const view = (await h.app.inject({ method: "GET", url: "/v1/checkout", headers: { "x-checkout-token": s.client_token } })).json();
  assert.ok(view.options.every((o: { chain: string }) => o.chain !== "unichain" && o.chain !== "dogecoin"));
  for (const n of view.networks) {
    assert.match(n.fee, /^(low|medium|high)$/);
    assert.ok(n.etaSeconds > 0);
  }
});

test("paying from a wallet: the server hands back one exact approval and the router call for this checkout", async () => {
  const { ROUTER } = await import("./harness.js");
  const usdc = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
  const h = await harness({ wallet: true });
  const m = await h.merchant();
  h.advance(25 * 3600_000); // past the payout address wait: wallet payments go straight to it
  const s = await h.session(m.api_key);
  const headers = { "x-checkout-token": s.client_token };

  const early = await h.app.inject({ method: "POST", url: "/v1/checkout/pay-tx", headers, payload: {} });
  assert.equal(early.statusCode, 400, "no wallet quote yet");

  const q = await h.app.inject({ method: "POST", url: "/v1/checkout/quote", headers, payload: { option_id: `arbitrum:${usdc}`, mode: "wallet" } });
  assert.equal(q.statusCode, 200, q.body);
  const r = await h.app.inject({ method: "POST", url: "/v1/checkout/pay-tx", headers, payload: {} });
  assert.equal(r.statusCode, 200, r.body);
  const tx = r.json();
  assert.equal(tx.chainId, 42161);
  assert.equal(tx.to, ROUTER);
  assert.equal(tx.value, "0");
  assert.equal(tx.approvals.length, 1);
  assert.equal(tx.approvals[0].token, usdc);
  assert.equal(tx.approvals[0].spender, ROUTER);
  assert.equal(tx.approvals[0].amount, q.json().payAmount, "approves exactly what this payment needs, never unlimited");
  assert.ok(tx.approvals[0].data.endsWith(BigInt(q.json().payAmount).toString(16).padStart(64, "0")));

  h.advance(10 * 60_000);
  const stale = await h.app.inject({ method: "POST", url: "/v1/checkout/pay-tx", headers, payload: {} });
  assert.notEqual(stale.statusCode, 200, "an expired price is never sent to the wallet");
});

test("reports and ratings from the checkout: only with the checkout's token, only well-formed, plain answers", async () => {
  const h = await harness();
  const m = await h.merchant();
  const s = await h.session(m.api_key);
  const post = (url: string, payload: unknown, token: string = s.client_token) => h.app.inject({ method: "POST", url, headers: { "x-checkout-token": token, origin: "https://checkout.recieve.test" }, payload: payload as object });
  assert.equal((await post("/v1/checkout/report", { category: "not_showing" }, "cs_" + "a".repeat(43))).statusCode, 404);
  assert.equal((await post("/v1/checkout/report", { category: "hack" })).statusCode, 400);
  assert.equal((await post("/v1/checkout/report", { category: "other", tx_hash: "0x<script>" })).statusCode, 400);
  assert.equal((await post("/v1/checkout/report", { category: "other", extra: 1 })).statusCode, 400);
  const r = await post("/v1/checkout/report", { category: "not_showing" });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().outcome, "status");
  assert.equal(r.json().title, "We're still waiting for your payment");
  assert.doesNotMatch(r.body, /—/);
  // no transaction lookup on this server: a reported ID goes to a person
  await h.app.inject({ method: "POST", url: "/v1/checkout/quote", headers: { "x-checkout-token": s.client_token }, payload: { option_id: "arbitrum:0xaf88d065e77c8cC2239327C5EDb3A432268e5831", mode: "deposit" } });
  const p = await post("/v1/checkout/report", { category: "not_showing", tx_hash: "0x" + "1".repeat(64) });
  assert.equal(p.json().outcome, "needs_person");
  assert.equal(p.json().escalated, true);
  assert.equal((await post("/v1/checkout/feedback", { rating: 0 })).statusCode, 400);
  assert.equal((await post("/v1/checkout/feedback", { rating: 5 })).statusCode, 409, "only after paying");
});
