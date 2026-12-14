import assert from "node:assert/strict";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { FailureGuard, FallbackFailureStore, SIGN_IN_RULES } from "@recievr/core";
import { SqlFailureStore, type SqlClient } from "../src/index.js";

const PEPPER = "p".repeat(32);

function pglite(db: PGlite): SqlClient {
  const wrap = (q: Pick<PGlite, "query">): SqlClient => ({
    query: (text, params) => q.query(text, params ?? []) as never,
    transaction: (fn) => db.transaction((tx) => fn(wrap(tx as unknown as PGlite))),
  });
  return wrap(db);
}

async function setup() {
  const db = new PGlite();
  const store = new SqlFailureStore(pglite(db), PEPPER);
  await store.migrate();
  await store.migrate(); // safe to run twice
  return { db, store };
}

test("two servers sharing Postgres share one limit", async () => {
  const { db, store } = await setup();
  const a = new FailureGuard(store, SIGN_IN_RULES, () => 1_000);
  const b = new FailureGuard(new SqlFailureStore(pglite(db), PEPPER), SIGN_IN_RULES, () => 1_000);
  for (let i = 0; i < 3; i++) await a.failed("203.0.113.9");
  assert.equal(await b.wait("203.0.113.9"), 0);
  for (let i = 0; i < 2; i++) await b.failed("203.0.113.9");
  assert.ok((await a.wait("203.0.113.9")) > 0, "server A sees server B's failures");
});

test("failures counted at the same moment are never lost", async () => {
  const { store } = await setup();
  const rule = SIGN_IN_RULES.ip;
  await Promise.all(Array.from({ length: 25 }, () => store.fail("k", rule, 5)));
  assert.equal((await store.get("k"))?.count, 25);
});

test("a count is forgotten after the quiet window, and a late write can't move time backwards", async () => {
  const { store } = await setup();
  const rule = { free: 1, baseMs: 1, maxMs: 10, windowMs: 100 };
  await store.fail("k", rule, 1000);
  await store.fail("k", rule, 1050);
  assert.equal((await store.get("k"))?.count, 2);
  assert.deepEqual(await store.fail("k", rule, 1150), { count: 1, last: 1150 });
  assert.equal((await store.fail("k", rule, 1100)).last, 1150);
});

test("client addresses and emails are stored only as keyed hashes", async () => {
  const { db, store } = await setup();
  await store.fail("src:4:203.0.113.9", SIGN_IN_RULES.ip, 1);
  await store.fail("acct:owner@example.com", SIGN_IN_RULES.ip, 1);
  const dump = JSON.stringify((await db.query("select * from recievr_failures")).rows);
  assert.doesNotMatch(dump, /203\.0\.113|owner|example/);
  const other = new SqlFailureStore(pglite(db), "q".repeat(32));
  assert.equal(await other.get("src:4:203.0.113.9"), undefined, "a different pepper finds nothing");
  assert.throws(() => new SqlFailureStore(pglite(db), "short"), /32 characters/);
});

test("clear and prune remove rows", async () => {
  const { store } = await setup();
  await store.fail("a", SIGN_IN_RULES.ip, 10);
  await store.fail("b", SIGN_IN_RULES.ip, 5_000);
  await store.clear("b");
  assert.equal(await store.get("b"), undefined);
  assert.equal(await store.prune(10_000, 1_000), 1);
  assert.equal(await store.get("a"), undefined);
});

test("with the database gone the guard still limits, from local memory", async () => {
  const { db, store } = await setup();
  const errors: unknown[] = [];
  const g = new FailureGuard(new FallbackFailureStore(store, undefined, (e) => errors.push(e)), SIGN_IN_RULES, () => 0);
  await db.close();
  for (let i = 0; i < 5; i++) await g.failed("203.0.113.77");
  assert.ok((await g.wait("203.0.113.77")) > 0);
  assert.ok(errors.length > 0);
});
