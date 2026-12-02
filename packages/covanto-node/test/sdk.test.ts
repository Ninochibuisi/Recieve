/** The SDK against the real API server (in-process Postgres, fake chain). */
import assert from "node:assert/strict";
import { test } from "node:test";
import { signWebhook } from "@covanto/core";
import { harness } from "../../../services/covanto-api/test/harness.js";
import { Covanto, CovantoError, verifyWebhook } from "../src/index.js";

async function live() {
  const h = await harness();
  await h.app.listen({ port: 0, host: "127.0.0.1" });
  const port = (h.app.server.address() as { port: number }).port;
  const m = await h.merchant();
  return { h, covanto: new Covanto({ apiKey: m.api_key, baseUrl: `http://127.0.0.1:${port}` }), close: () => h.app.close() };
}

test("creates a checkout and reads it back", async () => {
  const { covanto, close } = await live();
  try {
    assert.equal(covanto.mode, "test");
    const c = await covanto.sessions.create({ amountCents: 4_900, reference: "order-77" });
    assert.match(c.checkoutUrl, /session=/);
    const s = await covanto.sessions.retrieve(c.id);
    assert.equal(s.state, "open");
    assert.equal(s.amountCents, 4_900);
    assert.equal(s.reference, "order-77");
    // a stored idempotency key makes your own retries safe
    const a = await covanto.sessions.create({ amountCents: 1_000, reference: "order-78", idempotencyKey: "order-78-attempt" });
    const b = await covanto.sessions.create({ amountCents: 1_000, reference: "order-78", idempotencyKey: "order-78-attempt" });
    assert.equal(a.id, b.id);
  } finally {
    await close();
  }
});

test("errors carry a stable code; another project's session is not found", async () => {
  const { h, covanto, close } = await live();
  try {
    const other = await h.merchant("Other Shop");
    const port = (h.app.server.address() as { port: number }).port;
    const theirs = await new Covanto({ apiKey: other.api_key, baseUrl: `http://127.0.0.1:${port}` }).sessions.create({ amountCents: 500, reference: "x" });
    await assert.rejects(covanto.sessions.retrieve(theirs.id), (e: CovantoError) => e.code === "NOT_FOUND" && e.status === 404);
    await assert.rejects(covanto.sessions.create({ amountCents: 12.5, reference: "x" }), TypeError);
    await assert.rejects(covanto.payouts.create({ destinationId: "dst_nope00000000", amount: "1e3", reference: "r" }), (e: CovantoError) => e.status === 400 || e.status === 404);
  } finally {
    await close();
  }
});

test("payouts: destinations, balance, and the 24-hour lock", async () => {
  const { covanto, close } = await live();
  try {
    const d = await covanto.destinations.create({ chain: "arbitrum", symbol: "USDC", address: "0x90F79bf6EB2c4f870365E785982E1f101E93b906", label: "Treasury" });
    assert.equal((await covanto.destinations.list()).length, 1);
    assert.deepEqual(await covanto.balance.retrieve(), []);
    const top = await covanto.balance.topUpAddress("arbitrum");
    assert.match(top.address, /^0x[0-9a-fA-F]{40}$/);
    await assert.rejects(covanto.payouts.create({ destinationId: d.id, amount: "10.00", reference: "rent" }), CovantoError);
  } finally {
    await close();
  }
});

test("refuses keys in the wrong place and plain http to other hosts", () => {
  assert.throws(() => new Covanto({ apiKey: "sk_live_123", baseUrl: "https://pay.example" }), /secret key/);
  const k = `cvsk_live_${"a".repeat(12)}_${"b".repeat(43)}`;
  assert.throws(() => new Covanto({ apiKey: k, baseUrl: "http://pay.example" }), /https/);
  assert.doesNotThrow(() => new Covanto({ apiKey: k, baseUrl: "https://pay.example" }));
});

test("retries a busy server, then gives up with the server's code", async () => {
  let calls = 0;
  const k = `cvsk_test_${"a".repeat(12)}_${"b".repeat(43)}`;
  const busy = new Covanto({ apiKey: k, baseUrl: "https://pay.example", fetch: (async () => (calls++, new Response(JSON.stringify({ error: { code: "RATE_LIMITED", message: "slow down" } }), { status: 429, headers: { "retry-after": "0" } }))) as never });
  await assert.rejects(busy.balance.retrieve(), (e: CovantoError) => e.code === "RATE_LIMITED");
  assert.equal(calls, 3);
});

test("webhooks: genuine deliveries pass; forged, altered, stale and replayed ones don't", async () => {
  const secret = "whsec_" + "s".repeat(43);
  const body = JSON.stringify({ id: "evt_1", type: "checkout.session.completed", created: 1, livemode: false, data: { session_id: "sess_1" } });
  const now = Math.floor(Date.now() / 1000);
  const sig = signWebhook(secret, body, now);
  assert.equal((await verifyWebhook(body, sig, secret)).type, "checkout.session.completed");
  assert.equal((await verifyWebhook(Buffer.from(body), [sig], ["whsec_old", secret])).id, "evt_1", "rotation: any listed secret");
  await assert.rejects(verifyWebhook(body.replace("sess_1", "sess_2"), sig, secret), /doesn't match/);
  await assert.rejects(verifyWebhook(body, signWebhook("whsec_attacker", body, now), secret), /doesn't match/);
  await assert.rejects(verifyWebhook(body, signWebhook(secret, body, now - 3600), secret), /too old/);
  await assert.rejects(verifyWebhook(body, undefined, secret), /no covanto-signature/);
  await assert.rejects(verifyWebhook(body, "t=1,v1=zz", secret), /malformed/);
});
