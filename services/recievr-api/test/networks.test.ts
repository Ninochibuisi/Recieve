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
