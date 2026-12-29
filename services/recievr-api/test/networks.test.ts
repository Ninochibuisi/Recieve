/** Over HTTP: only networks the business can be paid on are offered, and a payment sent on the wrong one completes. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { harness } from "./harness.js";

const ADDR = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

test("a checkout lists a network only once the business is paid on it, and a wrong-network payment completes", async () => {
  const h = await harness({ sandbox: true });
  const m = await h.merchant();
  const nets = async (token: string) => (await h.app.inject({ url: "/v1/checkout", headers: { "x-checkout-token": token } })).json().networks.map((n: { id: string }) => n.id);
  const s = await h.session(m.api_key);
  assert.deepEqual(await nets(s.client_token), ["arbitrum"]);
  const simulate = (id: string) => h.app.inject({ method: "POST", url: `/v1/test/sessions/${id}/simulate`, headers: { authorization: `Bearer ${m.api_key}` }, payload: { outcome: "wrong_network" } });
  const early = await simulate(s.id);
  assert.equal(early.statusCode, 400);
  assert.match(early.json().error.message, /second network/);

  await h.engine.setNetworkPayouts(m.id, ["base"], ADDR);
  assert.deepEqual((await nets(s.client_token)).sort(), ["arbitrum", "base"]);
  const done = await simulate(s.id);
  assert.equal(done.statusCode, 200, done.body);
  const st = (await h.app.inject({ url: "/v1/checkout/status", headers: { "x-checkout-token": s.client_token } })).json();
  assert.equal(st.progress.step, "completed");
  assert.deepEqual(st.progress.paidOn, { chain: "base", chainName: "Base", symbol: "USDC" });
});

test("proof of payment: a page anyone can open, that says plainly when a payment is a test, unknown or not paid", async () => {
  const h = await harness({ sandbox: true });
  const m = await h.merchant("Ada <b>& Sons");
  const s = await h.session(m.api_key);
  const ask = () => h.app.inject({ method: "POST", url: "/v1/checkout/proof", headers: { "x-checkout-token": s.client_token, "content-type": "application/json" }, payload: "{}" });
  assert.equal((await ask()).statusCode, 409, "nothing to prove yet");
  await h.app.inject({ method: "POST", url: `/v1/test/sessions/${s.id}/simulate`, headers: { authorization: `Bearer ${m.api_key}` }, payload: { outcome: "paid" } });
  const r = await ask();
  assert.equal(r.statusCode, 200, r.body);
  const path = new URL(r.json().url).pathname;
  const page = await h.app.inject({ url: path });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /<h1[^>]*>Paid<\/h1>/);
  assert.match(page.body, /\$129/);
  assert.match(page.body, /Test payment\..*proves nothing/s);
  assert.match(page.body, /address bar says <b>checkout\.recievr\.test<\/b>/);
  assert.ok(!page.body.includes("<b>& Sons"), "names are escaped");
  assert.equal(page.headers["cache-control"], "no-store");
  assert.match(String(page.headers["content-security-policy"]), /default-src 'none'/);
  const bad = await h.app.inject({ url: path.slice(0, -3) + "AAA" });
  assert.equal(bad.statusCode, 404);
  assert.match(bad.body, /Don't hand anything over/);
});
