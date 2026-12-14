/**
 * M6: separate database logins, using docs/sql/recievr-roles.sql itself. The
 * server's login adds ledger rows and nothing more.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { AesGcmSealer, SqlControlStore, SqlPayoutStore, SqlStore, journal } from "@recievr/engine";
import { ledgerReady, pgliteClient } from "../src/runtime.js";

const TOKEN = "0xaf88d065e77c8cc2239327c5edb3a432268e5831";

async function steps() {
  const text = await readFile(new URL("../../../docs/sql/recievr-roles.sql", import.meta.url), "utf8");
  const run = (part: string) =>
    part
      .split("\n")
      .slice(1) // the rest of the step's heading line
      .filter((l) => !l.trim().startsWith("--"))
      .join("\n")
      .split(";")
      .map((x) => x.trim())
      .filter((x) => x && !/^grant connect on database/.test(x));
  const [, one, , three] = text.split(/^-- (?:1|2|3|4)\./m);
  return { one: run(one!), three: run(three!) };
}

test("M6 roles: with the documented logins the server can add ledger rows but never change, remove or unguard them", async () => {
  const pg = new PGlite();
  const db = pgliteClient(pg);
  const { one, three } = await steps();
  for (const q of one) await pg.query(q);
  // `recievr migrate`, as the owner login.
  await pg.query("set role recievr_owner");
  const sealer = new AesGcmSealer([["k1", randomBytes(32)]]);
  for (const s of [new SqlStore(db, sealer), new SqlPayoutStore(db, sealer), new SqlControlStore(db, sealer)]) await s.migrate();
  for (const q of three) await pg.query(q);
  // The server, as its own login.
  await pg.query("set role recievr_app");
  await ledgerReady(db, true);
  const store = new SqlPayoutStore(db, sealer);
  assert.equal(await store.post(journal.topUp("arbitrum:0xt:0", "mer_1", "arbitrum", TOKEN, "USDC", 500n)), "posted");
  assert.equal(await store.post(journal.reserve({ id: "po_1", merchantId: "mer_1", chain: "arbitrum", token: TOKEN, symbol: "USDC", amount: 200n })), "posted");
  assert.deepEqual(await store.verifyLedger(), []);
  for (const q of [
    "update recievr_ledger set amount = 1",
    "delete from recievr_ledger",
    "truncate recievr_ledger",
    "alter table recievr_ledger disable trigger user",
    "drop trigger recievr_ledger_frozen on recievr_ledger",
    "drop function recievr_append_only() cascade",
    "update recievr_journals set kind = 'x'",
    "create table sneaky (n int)",
  ]) {
    await assert.rejects(pg.query(q), /permission denied|must be owner/, q);
  }
  assert.deepEqual(await store.verifyLedger(), []);
});

test("M6 roles: the server refuses to start when the ledger's guards are missing or switched off", async () => {
  const pg = new PGlite();
  const db = pgliteClient(pg);
  await assert.rejects(ledgerReady(db, false), /guards are missing/);
  const store = new SqlPayoutStore(db);
  await store.migrate();
  await ledgerReady(db, false);
  await pg.query("alter table recievr_ledger disable trigger recievr_ledger_frozen");
  await assert.rejects(ledgerReady(db, false), /switched off/);
});
