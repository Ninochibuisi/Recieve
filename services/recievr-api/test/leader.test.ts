/**
 * One server runs the timed jobs; a standby takes over when it goes. Against
 * a real Postgres when RECIEVR_TEST_DATABASE_URL is set (the lock is
 * Postgres's own), and always against a stand-in with the same rules.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { PgLeader } from "../src/leader.js";

/** Advisory locks as Postgres keeps them: per connection, released when it ends. */
function fakePostgres() {
  const locks = new Map<string, number>();
  let next = 1;
  return {
    locks,
    connect: async () => {
      const pid = next++;
      const listeners: (() => void)[] = [];
      let open = true;
      const c = {
        pid,
        async query(sql: string, params: unknown[] = []) {
          if (!open) throw new Error("connection closed");
          const key = String(params[0]);
          if (sql.includes("pg_try_advisory_lock")) {
            const owner = locks.get(key);
            if (owner === undefined || owner === pid) locks.set(key, pid);
            return { rows: [{ ok: locks.get(key) === pid }] };
          }
          return { rows: locks.get(key) === pid ? [{ "?column?": 1 }] : [] };
        },
        async end() {
          if (!open) return;
          open = false;
          for (const [k, v] of locks) if (v === pid) locks.delete(k);
          for (const f of listeners) f();
        },
        on(_e: string, f: () => void) {
          listeners.push(f);
        },
        /** The network drops: Postgres frees the lock; the client finds out on its next query. */
        drop() {
          for (const [k, v] of locks) if (v === pid) locks.delete(k);
          open = false;
        },
      };
      return c;
    },
  };
}

test("one of several servers holds the jobs; when it goes, another takes over", async () => {
  const db = fakePostgres();
  const clients: Awaited<ReturnType<typeof db.connect>>[] = [];
  const connect = async () => {
    const c = await db.connect();
    clients.push(c);
    return c;
  };
  const changes: string[] = [];
  const a = new PgLeader(connect, (l) => void changes.push(`a ${l}`));
  const b = new PgLeader(connect, (l) => void changes.push(`b ${l}`));
  assert.equal(await a.check(), true);
  assert.equal(await b.check(), false);
  assert.equal(await a.check(), true, "still held");
  // A's connection is cut: it stops at its next check, and B takes over.
  clients[0]!.drop();
  assert.equal(await a.check(), false, "a server cut off from the database stops running jobs");
  assert.equal(await b.check(), true);
  assert.equal(await a.check(), false, "and doesn't take it back while B holds it");
  await b.close();
  assert.equal(await a.check(), true);
  assert.deepEqual(changes, ["a true", "a false", "b true", "b false", "a true"]);
  await a.close();
});

const url = process.env.RECIEVR_TEST_DATABASE_URL;
test("the same against a real Postgres", { skip: url ? false : "set RECIEVR_TEST_DATABASE_URL to run against a real Postgres" }, async () => {
  const a = PgLeader.fromUrl(url!);
  const b = PgLeader.fromUrl(url!);
  try {
    assert.equal(await a.check(), true);
    assert.equal(await b.check(), false);
    assert.equal(await a.check(), true, "found in pg_locks");
    // Kill A's connection from the database side, as a crash or network cut would.
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'recievr jobs lock' and pid in (select pid from pg_locks where locktype = 'advisory' and granted)");
    await admin.end();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(await b.check(), true, "the standby took over");
    assert.equal(await a.check(), false, "the old holder, back, finds it taken and stays standby");
    assert.equal(a.leading, false);
  } finally {
    await a.close();
    await b.close();
  }
});

test("a database connection dropped while idle is replaced; the server doesn't stop", { skip: url ? false : "set RECIEVR_TEST_DATABASE_URL to run against a real Postgres" }, async () => {
  const { pgClient } = await import("../src/runtime.js");
  const db = pgClient(url!);
  try {
    const pid = (await db.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid;
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("select pg_terminate_backend($1)", [pid]);
    await admin.end();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal((await db.query<{ one: number }>("select 1 as one")).rows[0]!.one, 1);
  } finally {
    await db.end();
  }
});
