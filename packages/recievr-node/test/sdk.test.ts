/** The SDK against the real API server (in-process Postgres, fake chain). */
import assert from "node:assert/strict";
import { test } from "node:test";
import { signWebhook } from "@recievr/core";
import { harness } from "../../../services/recievr-api/test/harness.js";
import { Recievr, RecievrError, verifyWebhook } from "../src/index.js";

async function live(opts: { sandbox?: boolean } = {}) {
  const h = await harness(opts);
  await h.app.listen({ port: 0, host: "127.0.0.1" });
  const port = (h.app.server.address() as { port: number }).port;
  const m = await h.merchant();
  return { h, recievr: new Recievr({ apiKey: m.api_key, baseUrl: `http://127.0.0.1:${port}` }), close: () => h.app.close() };
}

test("creates a checkout and reads it back", async () => {
  const { recievr, close } = await live();
  try {
    assert.equal(recievr.mode, "test");
    const c = await recievr.sessions.create({ amountCents: 4_900, reference: "order-77" });
    assert.match(c.checkoutUrl, /session=/);
    const s = await recievr.sessions.retrieve(c.id);
    assert.equal(s.state, "open");
    assert.equal(s.amountCents, 4_900);
    assert.equal(s.reference, "order-77");
    // a stored idempotency key makes your own retries safe
    const a = await recievr.sessions.create({ amountCents: 1_000, reference: "order-78", idempotencyKey: "order-78-attempt" });
    const b = await recievr.sessions.create({ amountCents: 1_000, reference: "order-78", idempotencyKey: "order-78-attempt" });
    assert.equal(a.id, b.id);
  } finally {
    await close();
  }
});

test("errors carry a stable code; another project's session is not found", async () => {
  const { h, recievr, close } = await live();
  try {
    const other = await h.merchant("Other Shop");
    const port = (h.app.server.address() as { port: number }).port;
    const theirs = await new Recievr({ apiKey: other.api_key, baseUrl: `http://127.0.0.1:${port}` }).sessions.create({ amountCents: 500, reference: "x" });
    await assert.rejects(recievr.sessions.retrieve(theirs.id), (e: RecievrError) => e.code === "NOT_FOUND" && e.status === 404);
    await assert.rejects(recievr.sessions.create({ amountCents: 12.5, reference: "x" }), TypeError);
    await assert.rejects(recievr.payouts.create({ destinationId: "dst_nope00000000", amount: "1e3", reference: "r" }), (e: RecievrError) => e.status === 400 || e.status === 404);
  } finally {
    await close();
  }
});

test("payouts: destinations, balance, and the 24-hour lock", async () => {
  const { recievr, close } = await live();
  try {
    const d = await recievr.destinations.create({ chain: "arbitrum", symbol: "USDC", address: "0x90F79bf6EB2c4f870365E785982E1f101E93b906", label: "Treasury" });
    assert.equal((await recievr.destinations.list()).length, 1);
    assert.deepEqual(await recievr.balance.retrieve(), []);
    const top = await recievr.balance.topUpAddress("arbitrum");
    assert.match(top.address, /^0x[0-9a-fA-F]{40}$/);
    await assert.rejects(recievr.payouts.create({ destinationId: d.id, amount: "10.00", reference: "rent" }), RecievrError);
  } finally {
    await close();
  }
});

test("refuses keys in the wrong place and plain http to other hosts", () => {
  assert.throws(() => new Recievr({ apiKey: "sk_live_123", baseUrl: "https://pay.example" }), /secret key/);
  const k = `rcsk_live_${"a".repeat(12)}_${"b".repeat(43)}`;
  assert.throws(() => new Recievr({ apiKey: k, baseUrl: "http://pay.example" }), /https/);
  assert.doesNotThrow(() => new Recievr({ apiKey: k, baseUrl: "https://pay.example" }));
});

test("retries a busy server, then gives up with the server's code", async () => {
  let calls = 0;
  const k = `rcsk_test_${"a".repeat(12)}_${"b".repeat(43)}`;
  const busy = new Recievr({ apiKey: k, baseUrl: "https://pay.example", fetch: (async () => (calls++, new Response(JSON.stringify({ error: { code: "RATE_LIMITED", message: "slow down" } }), { status: 429, headers: { "retry-after": "0" } }))) as never });
  await assert.rejects(busy.balance.retrieve(), (e: RecievrError) => e.code === "RATE_LIMITED");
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
  await assert.rejects(verifyWebhook(body, undefined, secret), /no recievr-signature/);
  await assert.rejects(verifyWebhook(body, "t=1,v1=zz", secret), /malformed/);
});

test("test.simulate plays a payment out in the sandbox", async () => {
  const { recievr, close } = await live({ sandbox: true });
  try {
    const c = await recievr.sessions.create({ amountCents: 2_500, reference: "order-sim" });
    const paid = await recievr.test.simulate(c.id, "paid");
    assert.equal(paid.state, "settled");
    assert.equal((await recievr.sessions.retrieve(c.id)).state, "settled");
    const u = await recievr.sessions.create({ amountCents: 2_500, reference: "order-sim-2" });
    assert.equal((await recievr.test.simulate(u.id, "underpaid")).state, "underpaid");
    await assert.rejects(recievr.test.simulate(u.id, "lost" as never), TypeError);
  } finally {
    await close();
  }
});

test("test.simulate is refused outside the sandbox and with a live key", async () => {
  const { recievr, close } = await live();
  try {
    const c = await recievr.sessions.create({ amountCents: 2_500, reference: "order-nosim" });
    await assert.rejects(recievr.test.simulate(c.id, "paid"), (e: unknown) => e instanceof RecievrError && e.status === 404);
  } finally {
    await close();
  }
  let calls = 0;
  const liveKey = new Recievr({ apiKey: "rcsk_live_abcdefghijkl_" + "a".repeat(43), fetch: (async () => { calls++; return new Response("{}"); }) as typeof fetch });
  await assert.rejects(liveKey.test.simulate("cs_x", "paid"), (e: unknown) => e instanceof RecievrError && e.code === "TEST_ONLY");
  assert.equal(calls, 0);
});
