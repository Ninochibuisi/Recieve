/**
 * M6: the ledger. Append only at the database, chained, balances rebuilt from it.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { AesGcmSealer, MemoryPayoutStore, SqlPayoutStore, journal, type SqlClient } from "../src/index.js";

const TOKEN = "0xaf88d065e77c8cc2239327c5edb3a432268e5831";

function pglite(db: PGlite): SqlClient {
  const wrap = (q: Pick<PGlite, "query">): SqlClient => ({
    query: (text, params) => q.query(text, params ?? []) as never,
    transaction: (fn) => db.transaction((tx) => fn(wrap(tx as unknown as PGlite))),
  });
  return wrap(db);
}
async function sql() {
  const db = new PGlite();
  const store = new SqlPayoutStore(pglite(db), new AesGcmSealer([["k1", randomBytes(32)]]));
  await store.migrate();
  return { db, store };
}
const payout = (id: string, amount: bigint) => ({ id, merchantId: "mer_1", chain: "arbitrum" as const, token: TOKEN, symbol: "USDC", amount });
const topUp = (n: number, amount: bigint) => journal.topUp(`arbitrum:0xtx${n}:0`, "mer_1", "arbitrum", TOKEN, "USDC", amount);

test("ledger: money in, reserved, sent and released, every step balanced, the books check out", async () => {
  for (const store of [new MemoryPayoutStore(), (await sql()).store]) {
    assert.equal(await store.post(topUp(1, 1_000n)), "posted");
    assert.equal(await store.post(topUp(1, 1_000n)), "duplicate", "the same transfer is credited once");
    assert.equal(await store.post(journal.reserve(payout("po_1", 600n))), "posted");
    assert.equal(await store.post(journal.reserve(payout("po_2", 600n))), "short", "can't reserve more than is available");
    assert.equal(await store.post(journal.sent(payout("po_1", 600n))), "posted");
    assert.equal(await store.post(journal.reserve(payout("po_3", 300n))), "posted");
    assert.equal(await store.post(journal.release(payout("po_3", 300n))), "posted");
    assert.equal(await store.post(journal.release(payout("po_3", 300n))), "duplicate", "released once");
    const [b] = await store.balances("mer_1");
    assert.equal(b?.available, 400n);
    assert.equal(b?.reserved, 0n);
    assert.deepEqual(await store.verifyLedger(), []);
    assert.equal((await store.ledgerHead()).n, 10);
  }
});

test("ledger: a journal that doesn't add up is refused before it is written", async () => {
  const { store } = await sql();
  await assert.rejects(store.post({ ...topUp(1, 5n), legs: [{ account: "available", amount: 5n }, { account: "inbound", amount: -4n }] }), /add up to zero/);
  await assert.rejects(store.post({ ...topUp(2, 5n), legs: [{ account: "available", amount: 5n }] }), /two legs/);
  assert.equal((await store.ledgerHead()).n, 0);
});

test("DONE WHEN: editing, deleting or emptying the ledger fails at the database", async () => {
  const { db, store } = await sql();
  await store.post(topUp(1, 1_000n));
  for (const q of ["update recievr_ledger set amount = 999999 where n = 1", "delete from recievr_ledger where n = 2", "truncate recievr_ledger", "update recievr_journals set kind = 'opening'", "delete from recievr_journals"]) {
    await assert.rejects(db.query(q), /append-only/, q);
  }
  assert.deepEqual(await store.verifyLedger(), []);
});

test("ledger: rewriting rows with the guard switched off is caught, and so is a doctored balance", async () => {
  const { db, store } = await sql();
  await store.post(topUp(1, 1_000n));
  await store.post(topUp(2, 2_000n));
  const anchor = await store.ledgerHead();
  await store.post(topUp(3, 3_000n));
  // An attacker who owns the database turns the guard off and edits a credit.
  await db.query("alter table recievr_ledger disable trigger user");
  await db.query("update recievr_ledger set amount = 900000 where n = 3");
  assert.match((await store.verifyLedger()).join("\n"), /row 3 was changed/);
  // Or recomputes nothing, but cuts the end off and moves the head back.
  await db.query("update recievr_ledger set amount = 2000 where n = 3");
  await db.query("delete from recievr_ledger where n > 2");
  await db.query("update recievr_ledger_head set n = 2, hash = (select hash from recievr_ledger where n = 2)");
  assert.match((await store.verifyLedger({ ...anchor, n: 4, hash: anchor.hash })).join("\n"), /no longer reaches row 4/);
  // A balance edited without a journal.
  const fresh = await sql();
  await fresh.store.post(topUp(1, 1_000n));
  await fresh.db.query("update recievr_balances set available = 50000");
  assert.match((await fresh.store.verifyLedger()).join("\n"), /50000 in balances but 1000 in the ledger/);
});

test("ledger: many posts at once keep one unbroken chain and the right balance", async () => {
  const { store } = await sql();
  await store.post(topUp(0, 100_000n));
  const results = await Promise.all(Array.from({ length: 60 }, (_, i) => store.post(i % 2 ? topUp(i + 1, 10n) : journal.reserve(payout(`po_${i}`, 7_000n)))));
  const reserved = results.filter((r, i) => i % 2 === 0 && r === "posted").length;
  assert.equal(reserved, 14, "100,000 covers 14 reservations of 7,000 plus the credits that landed first, never more");
  assert.deepEqual(await store.verifyLedger(), []);
  const [b] = await store.balances("mer_1");
  assert.equal(b!.available + b!.reserved, 100_000n + 30n * 10n);
});

test("ledger: balances from before the ledger get opening journals, dry run first", async () => {
  const { db, store } = await sql();
  await db.query(`insert into recievr_balances (merchant_id, chain, token, symbol, available, reserved) values ('mer_old', 'arbitrum', $1, 'USDC', 700, 50)`, [TOKEN]);
  assert.match((await store.verifyLedger()).join("\n"), /mer_old available/);
  const plan = await store.openFromBalances();
  assert.equal(plan.length, 1);
  assert.deepEqual(plan[0]!.legs.map((l) => [l.account, l.amount]), [["available", 700n], ["reserved", 50n], ["opening", -750n]]);
  assert.equal((await store.ledgerHead()).n, 0, "the dry run wrote nothing");
  await store.openFromBalances(true);
  assert.deepEqual(await store.verifyLedger(), []);
  assert.deepEqual(await store.openFromBalances(), [], "nothing left to open");
});
