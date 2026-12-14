/**
 * Restricted keys, project alerts and the referral link over HTTP.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { harness } from "./harness.js";

test("a restricted key gets 403 for what it wasn't given, and the main key still works", async () => {
  const h = await harness();
  const m = await h.merchant();
  const k = await h.engine.issueRestrictedKey(m.id, { label: "storefront", scopes: ["sessions:write"] });
  const s = await h.session(k.key);
  assert.ok(s.id, "it can start a checkout");
  const read = await h.app.inject({ method: "GET", url: `/v1/sessions/${s.id}`, headers: { authorization: `Bearer ${k.key}` } });
  assert.equal(read.statusCode, 403);
  assert.match(read.json().message ?? read.body, /isn't allowed/);
  const main = await h.app.inject({ method: "GET", url: `/v1/sessions/${s.id}`, headers: { authorization: `Bearer ${m.api_key}` } });
  assert.equal(main.statusCode, 200);

  await h.engine.revokeRestrictedKey(m.id, k.key_id);
  const after = await h.app.inject({ method: "POST", url: "/v1/sessions", headers: { authorization: `Bearer ${k.key}`, "idempotency-key": "idem-after-revoke" }, payload: { amount_cents: 1_000, reference: "x" } });
  assert.equal(after.statusCode, 401);
});

test("the checkout footer links to the site with the shop's referral code, and that code signs up a new project", async () => {
  const h = await harness({ siteUrl: "https://recievr.test" });
  const m = await h.merchant();
  const s = await h.session(m.api_key);
  const v = (await h.app.inject({ method: "GET", url: "/v1/checkout", headers: { "x-checkout-token": s.client_token } })).json();
  const code = h.engine.referralReport(m.id).then((r) => r.code);
  assert.equal(v.poweredBy, `https://recievr.test/?ref=${await code}`);

  const friend = await h.merchant("Southwind Records", "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC", { referral_code: await code });
  const report = await h.engine.referralReport(m.id);
  assert.deepEqual(report.projects.map((p) => p.id), [friend.id]);

  const bad = await h.app.inject({ method: "POST", url: "/v1/merchants", headers: { "x-admin-token": "admin-token-for-tests-0123456789abcdef" }, payload: { name: "X", domain: "x.example", webhook_url: "https://x.example/h", allowed_origins: ["https://x.example"], settlement: { chain: "arbitrum", symbol: "USDC", address: "0x90F79bf6EB2c4f870365E785982E1f101E93b906" }, referral_code: "ZZZZZZZZ" } });
  assert.equal(bad.statusCode, 400);
});

test("without a site address the checkout shows no link", async () => {
  const h = await harness();
  const m = await h.merchant();
  const s = await h.session(m.api_key);
  const v = (await h.app.inject({ method: "GET", url: "/v1/checkout", headers: { "x-checkout-token": s.client_token } })).json();
  assert.equal(v.poweredBy, undefined);
});
