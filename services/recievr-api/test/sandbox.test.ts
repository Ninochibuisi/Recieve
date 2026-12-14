import assert from "node:assert/strict";
import { test } from "node:test";
import { harness } from "./harness.js";

const simulate = (h: Awaited<ReturnType<typeof harness>>, key: string | null, id: string, outcome: unknown) =>
  h.app.inject({ method: "POST", url: `/v1/test/sessions/${id}/simulate`, headers: key ? { authorization: `Bearer ${key}` } : {}, payload: { outcome } as object });

test("outside the sandbox the simulation route doesn't exist, even with a valid key", async () => {
  const h = await harness();
  const m = await h.merchant();
  const s = await h.session(m.api_key);
  const r = await simulate(h, m.api_key, s.id, "paid");
  assert.equal(r.statusCode, 404);
  assert.equal(r.json().error.code, "NOT_FOUND");
  assert.equal((await h.engine.session(s.id))!.state, "open");
});

test("in the sandbox a simulated payment settles and the session shows it", async () => {
  const h = await harness({ sandbox: true });
  const m = await h.merchant();
  assert.match(m.api_key, /^rcsk_test_/);
  const s = await h.session(m.api_key);
  const r = await simulate(h, m.api_key, s.id, "paid");
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().state, "settled");
  assert.equal(r.json().paid_with.symbol, "USDC");
  const got = await h.app.inject({ method: "GET", url: `/v1/sessions/${s.id}`, headers: { authorization: `Bearer ${m.api_key}` } });
  assert.equal(got.json().state, "settled");
});

test("sandbox simulations refuse bad outcomes, other projects, missing keys and live keys", async () => {
  const h = await harness({ sandbox: true });
  const a = await h.merchant("A");
  const b = await h.merchant("B");
  const s = await h.session(a.api_key);
  assert.equal((await simulate(h, a.api_key, s.id, "free_money")).statusCode, 400);
  assert.equal((await simulate(h, b.api_key, s.id, "paid")).statusCode, 404, "another project's checkout looks like it doesn't exist");
  assert.equal((await simulate(h, null, s.id, "paid")).statusCode, 401);
  const liveLooking = a.api_key.replace("rcsk_test_", "rcsk_live_");
  const r = await simulate(h, liveLooking, s.id, "paid");
  assert.equal(r.statusCode, 401);
  assert.equal(r.json().error.message, "simulations take a test key");
  assert.equal((await h.engine.session(s.id))!.state, "open", "nothing happened");
});

test("a simulated short payment reports the shortfall to the merchant", async () => {
  const h = await harness({ sandbox: true });
  const m = await h.merchant();
  const s = await h.session(m.api_key);
  const r = await simulate(h, m.api_key, s.id, "underpaid");
  assert.equal(r.json().state, "underpaid");
});
