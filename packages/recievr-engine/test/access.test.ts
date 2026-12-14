/**
 * Who may do what, and what the project hears about. Restricted keys carry
 * only the scopes they were given; changes that open a new way for money to
 * leave are announced to the project the moment they happen.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { world, newCheckout } from "./helpers.js";

type W = Awaited<ReturnType<typeof world>>;
const events = async (w: W) => {
  await w.engine.tick();
  return w.sent.map((x) => JSON.parse(x.body) as { type: string; data: Record<string, unknown> });
};

test("a restricted key does only what it was given", async () => {
  const w = await world({ aged: true });
  const id = w.reg.merchant.id;
  const shop = await w.engine.issueRestrictedKey(id, { label: "storefront", scopes: ["sessions:write"] });
  assert.match(shop.key, /^rcrk_test_[0-9a-f]+_[A-Za-z0-9]{12}_/);

  const s = await w.engine.createSession(shop.key, { amount_cents: 1_000, reference: "Order R1" }, "idem-restricted-1");
  assert.ok(s.id, "it can start checkouts");
  await assert.rejects(w.engine.getSession(shop.key, s.id), /isn't allowed/, "but not read them");

  const reader = await w.engine.issueRestrictedKey(id, { label: "reports", scopes: ["sessions:read"] });
  assert.equal((await w.engine.getSession(reader.key, s.id)).id, s.id);
  await assert.rejects(w.engine.createSession(reader.key, { amount_cents: 1_000, reference: "x" }, "idem-restricted-2"), /isn't allowed/);
});

test("a revoked, altered or borrowed restricted key gets the same refusal as no key at all", async () => {
  const w = await world({ aged: true });
  const other = await world({ aged: true });
  const k = await w.engine.issueRestrictedKey(w.reg.merchant.id, { label: "storefront", scopes: ["sessions:write"] });
  const body = { amount_cents: 1_000, reference: "Order R2" };

  const flipped = k.key.slice(0, -1) + (k.key.endsWith("A") ? "B" : "A");
  await assert.rejects(w.engine.createSession(flipped, body, "idem-restricted-3"), /invalid API key/);
  // The same key presented to another project's server state is unknown there.
  await assert.rejects(other.engine.createSession(k.key, body, "idem-restricted-4"), /invalid API key/);

  await w.engine.revokeRestrictedKey(w.reg.merchant.id, k.key_id);
  await assert.rejects(w.engine.createSession(k.key, body, "idem-restricted-5"), /invalid API key/);
});

test("scopes are checked: none, unknown ones and a missing label are refused", async () => {
  const w = await world();
  const id = w.reg.merchant.id;
  await assert.rejects(w.engine.issueRestrictedKey(id, { label: "x", scopes: [] }), /scopes must be/);
  await assert.rejects(w.engine.issueRestrictedKey(id, { label: "x", scopes: ["admin" as never] }), /scopes must be/);
  await assert.rejects(w.engine.issueRestrictedKey(id, { label: "  ", scopes: ["sessions:read"] }), /label/);
});

test("the project hears at once when its payout address changes or a key is made or revoked", async () => {
  const w = await world({ aged: true });
  const id = w.reg.merchant.id;
  const k = await w.engine.issueRestrictedKey(id, { label: "storefront", scopes: ["sessions:write"] });
  await w.engine.revokeRestrictedKey(id, k.key_id);
  await w.engine.changeSettlement(id, "0x976EA74026E726554dB657fA54763abd0C3a0aa9");
  const got = await events(w);
  assert.deepEqual(
    got.map((e) => e.type),
    ["project.api_key_created", "project.api_key_revoked", "project.payout_address_changed"],
  );
  const change = got[2]!.data;
  assert.equal(change.new_address, "0x976EA74026E726554dB657fA54763abd0C3a0aa9");
  assert.ok(Date.parse(String(change.usable_from)) - w.now().getTime() >= 23 * 3600_000, "a day to act before money can reach it");
  assert.equal(JSON.stringify(got).includes(k.key), false, "the key itself is never sent anywhere");
});

test("the main secret key still does everything", async () => {
  const w = await world({ aged: true });
  const s = await newCheckout(w);
  assert.equal((await w.engine.getSession(w.reg.apiKey, s.id)).id, s.id);
});

test("live projects get a fresh payout address per payment unless they choose one address knowingly", async () => {
  const w = await world();
  const live = new (w.engine.constructor as typeof import("../src/index.js").RecievrEngine)((w.engine as unknown as { ports: never }).ports, { pepper: "p".repeat(40), checkoutBase: "https://checkout.recievr.test", routers: {}, hotWallets: {}, livemode: true });
  const base = { name: "Shop", domain: "shop.example", webhookUrl: "https://shop.example/hooks", allowedOrigins: ["https://shop.example"], settlement: { chain: "arbitrum" as const, symbol: "USDC", address: "0x976EA74026E726554dB657fA54763abd0C3a0aa9" } };
  await assert.rejects(live.registerMerchant(base), /fresh address/);
  const one = await live.registerMerchant({ ...base, singleAddress: true });
  assert.equal(one.merchant.settlementXpub, undefined, "one address, chosen knowingly");
});

test("the receipt invitation shows with the shop's referral link until the shop turns it off", async () => {
  const w = await world({ aged: true, site: "https://recievr.example/" });
  const s = await newCheckout(w);
  const view = () => w.engine.checkout(s.client_token);
  let v = await view();
  assert.match(v.poweredBy ?? "", /^https:\/\/recievr\.example\/\?ref=[A-Za-z2-9]{8}$/);
  assert.equal(v.receiptInvite, true);
  await w.engine.updateMerchant(w.reg.merchant.id, { receiptInvite: false });
  v = await view();
  assert.equal(v.receiptInvite, undefined, "the shop turned it off");
  assert.ok(v.poweredBy, "the footer mark still links");
  const plain = await world({ aged: true });
  const p = await plain.engine.checkout((await newCheckout(plain)).client_token);
  assert.equal(p.poweredBy, undefined);
  assert.equal(p.receiptInvite, undefined, "no public site, no invitation");
});
