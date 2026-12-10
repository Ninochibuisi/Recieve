import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { AesGcmSealer } from "@recieve/engine";
import { AccountStore, type Account } from "../src/accounts.js";
import { pgliteClient } from "../src/runtime.js";

const OLD = "old-pepper-".repeat(4);
const NEW = "new-pepper-".repeat(4);
const acct = (id: string, email: string): Account => ({ id, email, userHandle: id, passkeys: [], recoveryCodes: [], recoveryContact: null, recovery: null, networks: [], createdAt: "2026-12-01T00:00:00Z" } as unknown as Account);

test("pepper rotate: a dry run writes nothing; the real run moves every lookup, all or nothing", async () => {
  const db = pgliteClient(new PGlite());
  const sealer = new AesGcmSealer([["k1", randomBytes(32)]]);
  const before = new AccountStore(db, sealer, OLD);
  await before.migrate();
  await before.insert(acct("acc_1", "ada@example.com"));
  await before.insert(acct("acc_2", "bo@example.com"));
  await before.audit({ at: "2026-12-01T00:00:00Z", action: "project.created", org: "org_1", ip: "10.0.0.1" });
  await before.audit({ at: "2026-12-01T00:00:01Z", action: "signin", ip: "10.0.0.1" });
  await before.putSession("sess-tag", { accountId: "acc_1", kind: "full", created: 1, seen: 1 });
  await before.kvPut("code:x", { c: 1 }, Date.now() + 60_000);
  const snapshot = async () => JSON.stringify((await db.query("select * from recieve_accounts order by id")).rows) + JSON.stringify((await db.query("select * from recieve_account_audit order by n")).rows);
  const was = await snapshot();

  const after = new AccountStore(db, sealer, NEW);
  const dry = await after.rekey(OLD, false);
  assert.equal(dry.accounts, 2);
  assert.equal(dry.activity, 1, "only activity tied to a team has a lookup");
  assert.deepEqual(dry.cleared, { sessions: 1, invites: 0, shortLived: 1 });
  assert.equal(dry.samples.length, 3, "one sample for each kind: accounts, team activity, cleared");
  assert.equal(await snapshot(), was, "the dry run changed nothing");
  assert.equal(await after.byEmail("ada@example.com"), null, "before the real run, the new pepper finds nobody");

  await assert.rejects(new AccountStore(db, sealer, NEW).rekey("wrong-pepper-".repeat(3), true), /wasn't made with the old pepper; nothing was changed/);
  assert.equal(await snapshot(), was, "a refused run changed nothing");

  const done = await after.rekey(OLD, true);
  assert.equal(done.accounts, 2);
  assert.equal((await after.byEmail("ADA@example.com "))?.id, "acc_1", "sign-in by email works under the new pepper");
  assert.equal((await after.byEmail("bo@example.com"))?.id, "acc_2");
  assert.equal((await after.byId("acc_2"))?.email, "bo@example.com", "records open at their new rows");
  assert.equal((await after.activity("org_1")).length, 1, "team activity is found under the new pepper");
  assert.equal(await before.byEmail("ada@example.com"), null, "the old pepper finds nothing any more");
  assert.equal(await after.session("sess-tag"), null, "sessions were cleared");
  await assert.rejects(after.rekey(OLD, true), /wasn't made with the old pepper/, "running it twice is refused, not applied twice");
});
