import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { NATIVE } from "@recievr/core";
import { AesGcmSealer, SqlPayoutStore, SqlStore, type SqlClient } from "../src/index.js";
import { newCheckout, routerEvent, world } from "./helpers.js";

function pglite(db: PGlite): SqlClient {
  const wrap = (q: Pick<PGlite, "query">): SqlClient => ({
    query: (text, params) => q.query(text, params ?? []) as never,
    transaction: (fn) => db.transaction((tx) => fn(wrap(tx as unknown as PGlite))),
  });
  return wrap(db);
}

test("records are encrypted at rest: a database dump shows no references, names or secrets", async () => {
  const db = new PGlite();
  const sealer = new AesGcmSealer([["k1", randomBytes(32)]]);
  const store = new SqlStore(pglite(db), sealer);
  await store.migrate();
  const w = await world({ store, aged: true });
  const s = await w.engine.createSession(w.reg.apiKey, { amount_cents: 12_900, reference: "Order SECRET-1042 for Jane" }, "order-SECRET-1042");
  // a deposit address is handed out, then the customer pays from their wallet instead
  const d = await w.engine.quote(s.client_token, { chain: "arbitrum", token: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", mode: "deposit" });
  const depositAddress = (d.quote as { depositAddress: string }).depositAddress;
  assert.deepEqual(await store.watchedDepositKeys(), [`arbitrum:${depositAddress.toLowerCase()}`]);
  await w.engine.quote(s.client_token, { chain: "arbitrum", token: NATIVE, mode: "wallet" });
  await w.engine.ingestRouterEvent(routerEvent(s.id, { depth: 300 }));
  await w.engine.tick();
  const dump = JSON.stringify([
    ...(await db.query("select * from recievr_sessions")).rows,
    ...(await db.query("select * from recievr_merchants")).rows,
    ...(await db.query("select * from recievr_outbox")).rows,
    ...(await db.query("select * from recievr_idempotency")).rows,
  ]);
  for (const secret of ["SECRET-1042", "Jane", "Northwind", w.reg.webhookSecret, "northwind.example", "12900", depositAddress.slice(2, 12), depositAddress.slice(2, 12).toLowerCase()]) assert.ok(!dump.includes(secret), `dump contains ${secret}`);
  // and the engine still reads everything back
  assert.equal((await w.engine.checkout(s.client_token)).reference, "Order SECRET-1042 for Jane");
  assert.equal((await w.engine.checkout(s.client_token)).state, "settled");
});

test("keys rotate: old records stay readable, new ones use the new key, a missing key fails loudly", async () => {
  const k1 = randomBytes(32);
  const k2 = randomBytes(32);
  const a = new AesGcmSealer([["k1", k1]]);
  const sealedOld = a.seal('{"x":1}');
  const rotated = new AesGcmSealer([["k2", k2], ["k1", k1]]);
  assert.equal(rotated.open(sealedOld), '{"x":1}');
  assert.match(rotated.seal("{}"), /"\$enc":"k2"/);
  assert.throws(() => new AesGcmSealer([["k2", k2]]).open(sealedOld), /no data key "k1"/);
  // tampering is detected
  const box = JSON.parse(sealedOld);
  box.ct = Buffer.from("tampered!").toString("base64");
  assert.throws(() => a.open(JSON.stringify(box)));
});

test("payout records are encrypted too", async () => {
  const db = new PGlite();
  const ps = new SqlPayoutStore(pglite(db), new AesGcmSealer([["k1", randomBytes(32)]]));
  await ps.migrate();
  await ps.putDestination({ id: "dst_1", merchantId: "mer_1", chain: "arbitrum", token: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", symbol: "USDC", address: "0x90F79bf6EB2c4f870365E785982E1f101E93b906", label: "Treasury wallet", confirmedAt: new Date() });
  const dump = JSON.stringify((await db.query("select * from recievr_destinations")).rows);
  assert.ok(!dump.includes("Treasury") && !dump.includes("90F79bf6"));
  assert.equal((await ps.destinations("mer_1"))[0]?.label, "Treasury wallet");
});

test("each payment can settle to a fresh address of the merchant's, so revenue can't be added up on chain", async () => {
  const w = await world({ aged: true });
  const ports = (w.engine as unknown as { ports: { payTo?: unknown } }).ports;
  let i = 0;
  const fresh = ["0x976EA74026E726554dB657fA54763abd0C3a0aa9", "0x14dC79964da2C08b23698B3D3cc7Ca32193d9955"];
  ports.payTo = async () => fresh[i++] as string;
  const m = (w.reg.merchant as { settlementXpub?: string });
  m.settlementXpub = "xpub-for-test";
  const store = (w.engine as unknown as { store: { putMerchant: (x: unknown) => Promise<void> } }).store;
  await store.putMerchant(w.reg.merchant);
  const a = await newCheckout(w);
  const b = await newCheckout(w);
  const sa = await w.engine.session(a.id);
  const sb = await w.engine.session(b.id);
  assert.equal(sa?.payTo, fresh[0]);
  assert.equal(sb?.payTo, fresh[1]);
  // the payment is only accepted if the router paid that session's own address
  await w.engine.quote(a.client_token, { chain: "arbitrum", token: NATIVE, mode: "wallet" });
  await w.engine.ingestRouterEvent(routerEvent(a.id, { depth: 300 })); // pays the fixed address: refused
  await w.engine.tick();
  assert.equal((await w.engine.checkout(a.client_token)).state, "awaiting_payment");
  await w.engine.ingestRouterEvent(routerEvent(a.id, { depth: 300, txHash: "0xpay2", merchant: fresh[0] as string }));
  await w.engine.tick();
  assert.equal((await w.engine.checkout(a.client_token)).state, "settled");
});

test("rotating a project's key revokes the old one immediately", async () => {
  const w = await world();
  const fresh = await w.engine.rotateApiKey(w.reg.merchant.id);
  await assert.rejects(w.engine.authenticate(w.reg.apiKey));
  assert.equal((await w.engine.authenticate(fresh)).id, w.reg.merchant.id);
  assert.equal((await w.engine.merchants()).length, 1);
});
