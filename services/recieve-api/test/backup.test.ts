/**
 * Encrypted backups (build plan M7): any change to a backup file is refused
 * before anything is loaded, and a restore proves itself (row counts and the
 * whole ledger against the head recorded at backup time). The full round trip
 * runs against a real Postgres with its tools when RECIEVE_TEST_DATABASE_URL
 * is set.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import pg from "pg";
import { AesGcmSealer, SqlPayoutStore, journal } from "@recieve/engine";
import { backup, openFrom, parseBackupKeys, restore, sealTo } from "../src/backup.js";
import { pgClient } from "../src/runtime.js";

const KEY: [string, Buffer] = ["b1", randomBytes(32)];
const text = async (r: Readable) => {
  const parts: Buffer[] = [];
  for await (const c of r) parts.push(c as Buffer);
  return Buffer.concat(parts);
};
async function sealed(body: Buffer) {
  const dir = await mkdtemp(join(tmpdir(), "bk-"));
  const file = join(dir, "b.enc");
  await sealTo(Readable.from([body]), createWriteStream(file), KEY);
  return { dir, file };
}

test("a backup file reads back only whole and unchanged, with the right key", async () => {
  const body = randomBytes(300_000);
  const { dir, file } = await sealed(body);
  try {
    assert.ok((await text(await openFrom(file, [KEY]))).equals(body));
    const raw = await readFile(file);
    assert.ok(!raw.includes(body.subarray(0, 64)), "the contents are not readable in the file");
    for (const [what, at] of [["body", raw.length >> 1], ["tag", raw.length - 3], ["header", 30]] as const) {
      const bad = Buffer.from(raw);
      bad[at] = (bad[at] as number) ^ 1;
      await writeFile(file, bad);
      await assert.rejects(async () => text(await openFrom(file, [KEY])), Error, what);
    }
    await writeFile(file, raw.subarray(0, raw.length - 100));
    await assert.rejects(async () => text(await openFrom(file, [KEY])), Error, "cut short");
    await writeFile(file, raw);
    await assert.rejects(openFrom(file, [["b2", randomBytes(32)]]), /backup key "b1", which isn't in RECIEVE_BACKUP_KEY/);
    await assert.rejects(async () => text(await openFrom(file, [["b1", randomBytes(32)]])), Error, "the wrong key with the right name");
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("backup keys are id:base64 pairs of 32 bytes", () => {
  assert.equal(parseBackupKeys(`b1:${randomBytes(32).toString("base64")}`)[0]?.[0], "b1");
  assert.deepEqual(parseBackupKeys(undefined), []);
  assert.throws(() => parseBackupKeys("b1:short"), /32-byte/);
});

const url = process.env.RECIEVE_TEST_DATABASE_URL;
const tools = spawnSync(process.env.RECIEVE_PG_BIN ? join(process.env.RECIEVE_PG_BIN, "pg_dump") : "pg_dump", ["--version"]).status === 0;
test("restore drill: back up a real database, restore it elsewhere, and prove it", { skip: url && tools ? false : "set RECIEVE_TEST_DATABASE_URL and have pg_dump/pg_restore (or RECIEVE_PG_BIN) to run against a real Postgres" }, async () => {
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  const name = (s: string) => `recieve_bk_${s}_${randomBytes(4).toString("hex")}`;
  const [src, dst, dst2, dst3] = [name("src"), name("dst"), name("dst2"), name("dst3")];
  const at = (db: string) => {
    const u = new URL(url!);
    u.pathname = `/${db}`;
    return u.toString();
  };
  for (const d of [src, dst, dst2, dst3]) await admin.query(`create database ${d}`);
  const dir = await mkdtemp(join(tmpdir(), "bk-"));
  const sealer = new AesGcmSealer([["k1", randomBytes(32)]]);
  const pools: ReturnType<typeof pgClient>[] = [];
  const open = (db: string) => {
    const p = pgClient(at(db));
    pools.push(p);
    return p;
  };
  try {
    const store = new SqlPayoutStore(open(src), sealer);
    await store.migrate();
    for (let i = 0; i < 25; i++) assert.equal(await store.post(journal.topUp(`arbitrum:0xtx${i}:0`, `mer_${i % 3}`, "arbitrum", "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", "USDC", BigInt(1_000_000 + i))), "posted");
    const file = join(dir, "drill.enc");
    const m = await backup({ url: at(src), key: KEY, out: file });
    assert.equal(m.ledger.n > 0, true);
    assert.equal(m.database, src);
    assert.ok(m.rows.recieve_ledger! > 0);

    const back = await restore({ file, keys: [KEY], into: at(dst) });
    assert.deepEqual(back.ledger, m.ledger);
    const restored = new SqlPayoutStore(open(dst), sealer);
    assert.deepEqual(await restored.verifyLedger(m.ledger), [], "the restored ledger checks out against the head at backup time");
    assert.deepEqual(await restored.allBalances(), await store.allBalances());
    // The restored ledger is still append-only.
    const c = new pg.Client({ connectionString: at(dst) });
    await c.connect();
    await assert.rejects(c.query("update recieve_ledger set amount = amount + 1"), /append-only|not allowed|refused/i);
    await c.end();

    await assert.rejects(restore({ file, keys: [KEY], into: at(dst) }), /not empty/);
    const raw = await readFile(file);
    raw[raw.length >> 1] = (raw[raw.length >> 1] as number) ^ 1;
    await writeFile(join(dir, "bad.enc"), raw);
    await assert.rejects(restore({ file: join(dir, "bad.enc"), keys: [KEY], into: at(dst2) }), /changed or damaged/);
    const left = new pg.Client({ connectionString: at(dst2) });
    await left.connect();
    assert.equal((await left.query("select count(*)::int as n from information_schema.tables where table_schema = 'public'")).rows[0].n, 0, "nothing was loaded from the changed file");
    await left.end();
    // The wrong data keys can't vouch for the ledger.
    await restore({ file, keys: [KEY], into: at(dst3) });
    assert.notDeepEqual(await new SqlPayoutStore(open(dst3), new AesGcmSealer([["k1", randomBytes(32)]])).verifyLedger(m.ledger), []);
  } finally {
    for (const p of pools) await p.end();
    await rm(dir, { recursive: true, force: true });
    for (const d of [src, dst, dst2, dst3]) await admin.query(`drop database if exists ${d} with (force)`).catch(() => {});
    await admin.end();
  }
});
