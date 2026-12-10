/**
 * Several servers starting at once on a fresh database (scaling out, a rolling restart, a command run while a
 * server starts) all come up: schema changes run one process at a time. Needs a real Postgres.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import { loadConfig } from "../src/config.js";
import { openRuntime } from "../src/runtime.js";

const url = process.env.RECIEVE_TEST_DATABASE_URL;
test("five servers starting together on an empty database all start", { skip: url ? false : "set RECIEVE_TEST_DATABASE_URL to run against a real Postgres" }, async () => {
  const name = `recieve_race_${randomBytes(4).toString("hex")}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`create database ${name}`);
  const at = new URL(url!);
  at.pathname = `/${name}`;
  try {
    const cfg = loadConfig({ DATABASE_URL: at.toString(), RECIEVE_DATA_KEY: `k1:${randomBytes(32).toString("base64")}` } as NodeJS.ProcessEnv);
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => openRuntime(cfg)));
    const failed = results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason));
    assert.deepEqual(failed, [], "every server started");
    for (const r of results) if (r.status === "fulfilled") await (r.value.db as unknown as { end?: () => Promise<void> }).end?.();
  } finally {
    await admin.query(`drop database if exists ${name} with (force)`);
    await admin.end();
  }
});
