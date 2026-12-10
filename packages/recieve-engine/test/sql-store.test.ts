/**
 * The engine on real Postgres (PGlite: Postgres compiled to run in-process),
 * including two workers racing on the same payment.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { NATIVE } from "@recieve/core";
import { AesGcmSealer, ConflictError, SqlRevenueStore, SqlStore, decode, encode, type Earning, type SqlClient, type Sweep } from "../src/index.js";
import { DEPOSIT_TRON, HOT_ARB, MERCHANT_ADDR, deposit, newCheckout, routerEvent, usdcArb, usdtTron, world } from "./helpers.js";

// production runs encrypted, so the Postgres tests do too
const SEALER = new AesGcmSealer([["k1", Buffer.alloc(32, 9)]]);

function pglite(db: PGlite): SqlClient {
  const wrap = (q: Pick<PGlite, "query">): SqlClient => ({
    query: (text, params) => q.query(text, params ?? []) as never,
    transaction: (fn) => db.transaction((tx) => fn(wrap(tx as unknown as PGlite))),
  });
  return wrap(db);
}

async function sqlStore() {
  const db = new PGlite();
  const store = new SqlStore(pglite(db), SEALER);
  await store.migrate();
  return { db, store };
}

test("the codec keeps big integers and dates exact", () => {
  const v = { a: 123456789012345678901234567890n, d: new Date("2026-12-02T12:00:00.123Z"), n: [1n, { x: -5n }] };
  const back = decode<typeof v>(encode(v));
  assert.equal(back.a, v.a);
  assert.equal(back.d.getTime(), v.d.getTime());
  assert.deepEqual(back.n, [1n, { x: -5n }]);
});

test("Postgres: wallet payment end to end, merchant notified once", async () => {
  const { store } = await sqlStore();
  const w = await world({ store, aged: true });
  const s = await newCheckout(w);
  await w.engine.quote(s.client_token, { chain: "arbitrum", token: NATIVE, mode: "wallet" });
  await w.engine.ingestRouterEvent(routerEvent(s.id, { depth: 300 }));
  await w.engine.tick();
  assert.equal((await w.engine.checkout(s.client_token)).state, "settled");
  await w.engine.tick();
  assert.equal(w.sent.length, 1);
  assert.equal(JSON.parse(w.sent[0]!.body).type, "checkout.session.completed");
});

test("Postgres: deposit payment through conversion and forward survives a restart", async () => {
  const { db, store } = await sqlStore();
  const w = await world({ store });
  const s = await newCheckout(w);
  await w.engine.quote(s.client_token, { chain: "tron", token: usdtTron.address, mode: "deposit" });
  await w.engine.ingestDeposit("tron", DEPOSIT_TRON, deposit({ depth: 25 }));
  await w.engine.tick();
  assert.equal((await w.engine.checkout(s.client_token)).state, "converting");

  // A new engine process on the same database sees exactly where the old one was.
  const restarted = await world({ store: new SqlStore(pglite(db), SEALER) });
  const sess = await restarted.engine.session(s.id);
  assert.equal(sess?.state, "converting");
  assert.equal(sess?.conversion?.amountIn, 129_000_000n, "bigint survived the round trip");
  assert.equal((await restarted.engine.checkout(s.client_token)).state, "converting", "the customer's link still works");

  await w.engine.ingestConversionResult(s.id, { txHash: "0xconv1", outAmount: 128_950_000n, depth: 300, canonical: true, succeeded: true });
  w.advance(25 * 3600_000);
  await w.engine.tick();
  await w.engine.tick();
  await w.engine.ingestForwardTransfer(s.id, { chain: "arbitrum", txHash: "0xfwd1", logIndex: 0, token: usdcArb.address, from: HOT_ARB, to: MERCHANT_ADDR, amount: 128_305_250n, depth: 300, canonical: true, succeeded: true });
  await w.engine.tick();
  assert.equal((await w.engine.checkout(s.client_token)).state, "settled");
  assert.deepEqual(
    w.sent.map((h) => JSON.parse(h.body).type),
    ["checkout.session.completed", "payout.settled"],
  );
});

test("Postgres: a stale save is refused (optimistic locking)", async () => {
  const { store } = await sqlStore();
  const w = await world({ store });
  const s = await newCheckout(w);
  const a = await store.getSession(s.id);
  const b = await store.getSession(s.id);
  a!.value.notes.push("worker A");
  b!.value.notes.push("worker B");
  await store.saveSession(a!.value, a!.version, []);
  await assert.rejects(store.saveSession(b!.value, b!.version, []), ConflictError);
  assert.deepEqual((await store.getSession(s.id))!.value.notes, ["worker A"]);
});

test("Postgres: two workers racing on one payment settle it once and notify once", async () => {
  const { store } = await sqlStore();
  const w1 = await world({ store, aged: true });
  const s = await newCheckout(w1);
  await w1.engine.quote(s.client_token, { chain: "arbitrum", token: NATIVE, mode: "wallet" });
  await w1.engine.ingestRouterEvent(routerEvent(s.id, { depth: 300 }));
  // A second engine (another worker) on the same database, sharing the merchant.
  const { RecieveEngine } = await import("../src/index.js");
  const w2engine = new RecieveEngine((w1.engine as unknown as { ports: never }).ports, { pepper: "p".repeat(40), checkoutBase: "https://checkout.recieve.test", routers: { arbitrum: "0x5FbDB2315678afecb367f032d93F642f64180aa3" }, hotWallets: {} }, store);
  await Promise.all([w1.engine.tick(), w2engine.tick(), w1.engine.tick(), w2engine.tick()]);
  await Promise.all([w1.engine.tick(), w2engine.tick()]);
  const final = await store.getSession(s.id);
  assert.equal(final?.value.state, "settled");
  const events = await store.outboxFor(w1.reg.merchant.id);
  assert.equal(events.filter((e) => e.event.type === "checkout.session.completed").length, 1, "exactly one completion event");
  assert.equal(w1.sent.length, 1, "and it was delivered exactly once");
});

test("Postgres: indexes are unique, so one deposit address can't belong to two sessions", async () => {
  const { store } = await sqlStore();
  const w = await world({ store });
  const a = await newCheckout(w);
  const b = await newCheckout(w);
  await w.engine.quote(a.client_token, { chain: "tron", token: usdtTron.address, mode: "deposit" });
  // The test address allocator hands out the same address every time: the second assignment must fail.
  await assert.rejects(w.engine.quote(b.client_token, { chain: "tron", token: usdtTron.address, mode: "deposit" }));
});

test("watcher places survive in the database and move forward", async () => {
  const { store } = await sqlStore();
  assert.equal(await store.getCursor("deposits:arbitrum"), null);
  await store.setCursor("deposits:arbitrum", 529_937_185);
  await store.setCursor("deposits:arbitrum", 529_937_900);
  await store.setCursor("router:arbitrum", 12);
  assert.equal(await store.getCursor("deposits:arbitrum"), 529_937_900);
  assert.equal(await store.getCursor("router:arbitrum"), 12);
});

test("Postgres: reports a person must see are found by a plain flag; the customer's words stay encrypted", async () => {
  const { db, store } = await sqlStore();
  const w = await world({ store });
  const s = await newCheckout(w);
  await w.engine.quote(s.client_token, { chain: "tron", token: usdtTron.address, mode: "deposit" });
  const r = await w.engine.reportIssue(s.client_token, { category: "other", message: "paid from my exchange", contact: "me@example.com" });
  assert.deepEqual((await w.engine.openReports()).map((x) => x.report.id), [r.id]);
  const raw = JSON.stringify((await db.query("select * from recieve_sessions")).rows);
  assert.doesNotMatch(raw, /paid from my exchange|me@example\.com/);
  await w.engine.resolveReport(s.id, r.id, "owner", "done");
  assert.deepEqual(await store.attentionIds(10), []);
});

test("Postgres: settled payments are read in order without skipping, and revenue moves take their fees all or nothing", async () => {
  const { db, store } = await sqlStore();
  const w = await world({ store, aged: true });
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) ids.push((await w.engine.createSession(w.reg.apiKey, { amount_cents: 1000 + i, reference: `r${i}` }, `settled-${i}-xxxx`)).id);
  // Same millisecond for several rows, the worst case for a cursor; rows from the last minute wait.
  await db.query(`update recieve_sessions set state = 'settled', updated_at = date_trunc('second', now()) - interval '2 minutes' where id = any($1::text[])`, [ids.slice(0, 4)]);
  await db.query(`update recieve_sessions set state = 'settled' where id = $1`, [ids[4]]);
  const seen: string[] = [];
  let cur: { at: number; id: string } | null = null;
  for (let i = 0; i < 10; i++) {
    const page = await store.settledSince(cur, 1);
    seen.push(...page.ids);
    cur = page.next;
    if (!page.ids.length) break;
  }
  assert.deepEqual(seen.sort(), ids.slice(0, 4).sort(), "each once, the fresh one waits");

  const rev = new SqlRevenueStore(pglite(db), SEALER);
  await rev.migrate();
  const e = (sessionId: string, held: Earning["held"]): Earning => ({ sessionId, merchantId: "m", chain: "arbitrum", token: usdcArb.address, symbol: "USDC", decimals: 6, amount: 5_000n, held, from: HOT_ARB, at: new Date() });
  assert.equal(await rev.putEarning(e("a", "wallet")), true);
  assert.equal(await rev.putEarning(e("a", "wallet")), false);
  await rev.putEarning(e("b", "wallet"));
  await rev.putEarning(e("c", "treasury"));
  assert.deepEqual((await rev.unswept(10)).map((x) => x.sessionId), ["a", "b"]);
  const sweep = (id: string, sessions: string[]): Sweep => ({ id, chain: "arbitrum", token: usdcArb.address, symbol: "USDC", decimals: 6, from: HOT_ARB, to: MERCHANT_ADDR, amount: 10_000n, sessions, status: "planned", hashes: [], attempts: 0, createdAt: new Date() });
  assert.equal(await rev.claim(sweep("s1", ["a", "c"])), false, "a fee paid to the treasury on chain can't be moved");
  assert.deepEqual((await rev.unswept(10)).length, 2, "nothing was taken by the refused move");
  assert.equal(await rev.claim(sweep("s1", ["a", "b"])), true);
  assert.equal(await rev.claim(sweep("s2", ["b"])), false, "never twice");
  const [open] = await rev.openSweeps();
  assert.equal(open!.value.amount, 10_000n);
  assert.equal(await rev.saveSweep({ ...open!.value, status: "failed" }, open!.version), true);
  assert.equal(await rev.saveSweep({ ...open!.value, status: "failed" }, open!.version), false, "a stale writer loses");
  await rev.release(open!.value);
  assert.equal((await rev.unswept(10)).length, 2);
  const raw = (await db.query<{ sealed: string }>(`select sealed from recieve_revenue limit 1`)).rows[0]!.sealed;
  assert.ok(!raw.includes(HOT_ARB.slice(2, 12)), "records are sealed");
});
