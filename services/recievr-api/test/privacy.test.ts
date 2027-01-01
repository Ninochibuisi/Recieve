/** What strangers, log readers and link holders can learn. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { safeUrl } from "../src/log-safe.js";
import { harness } from "./harness.js";

test("PEN: a secret link never reaches the request log", () => {
  for (const k of ["r", "p", "i"]) assert.equal(safeUrl(`/${k}/sess_1.rfd_2.SECRET?x=SECRET`), `/${k}/[hidden]`);
  assert.equal(safeUrl("/v1/checkout/local/price?country=BR&SECRET=1"), "/v1/checkout/local/price");
  assert.equal(safeUrl("/l/plink_12345678"), "/l/plink_12345678");
});

test("PEN: a proof link shows the payment is real and nothing that leads to the shop's wallet", async () => {
  const h = await harness({ livemode: true });
  const wallet = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
  const m = await h.merchant("Shop", wallet);
  const c = await h.session(m.api_key);
  const st = (await h.store.getSession(c.id))!;
  const tx = `0x${"ab".repeat(32)}`;
  await h.store.saveSession({ ...st.value, state: "settled", payment: { txHash: tx, chain: "arbitrum" }, history: [...st.value.history, { at: new Date(), event: "payment_confirmed", state: "paid" }] }, st.version, []);
  const r = await h.app.inject({ method: "POST", url: "/v1/checkout/proof", headers: { "x-checkout-token": c.client_token } });
  const page = await h.app.inject({ url: new URL((r.json() as { url: string }).url).pathname });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Paid/);
  for (const secret of [wallet.toLowerCase(), tx, "scan"]) assert.ok(!page.body.toLowerCase().includes(secret), secret);
});
