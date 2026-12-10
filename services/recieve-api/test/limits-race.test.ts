/**
 * Launch limits across servers: two servers (two connection pools) taking checkouts for one project at the
 * same moment never keep more than the day's limit between them. Needs a real Postgres.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import { AesGcmSealer, RecieveEngine, SqlStore } from "@recieve/engine";
import { world } from "../../../packages/recieve-engine/test/helpers.js";
import { pgClient } from "../src/runtime.js";

const url = process.env.RECIEVE_TEST_DATABASE_URL;
test("Postgres: two servers taking checkouts at once never keep more than the day's limit", { skip: url ? false : "set RECIEVE_TEST_DATABASE_URL to run against a real Postgres" }, async () => {
  const name = `recieve_limits_${randomBytes(4).toString("hex")}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`create database ${name}`);
  const at = new URL(url!);
  at.pathname = `/${name}`;
  const a = pgClient(at.toString());
  const b = pgClient(at.toString());
  try {
    const sealer = new AesGcmSealer([["k1", Buffer.alloc(32, 3)]]);
    const s1 = new SqlStore(a, sealer);
    await s1.migrate();
    const s2 = new SqlStore(b, sealer);
    const w = await world({ store: s1, limits: { max: 500_000, daily: 1_000_000 } });
    const second = new RecieveEngine((w.engine as unknown as { ports: never }).ports, { pepper: "p".repeat(40), checkoutBase: "https://checkout.recieve.test", routers: {}, hotWallets: {}, maxCheckoutCents: 500_000, dailyCheckoutCents: 1_000_000 }, s2);
    for (let round = 0; round < 3; round++) {
      const all = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => (i % 2 ? second : w.engine).createSession(w.reg.apiKey, { amount_cents: 300_000, reference: `r${round}-${i}` }, `race-${round}-${i}-0000`)));
      const kept = (await s1.sessionsFor(w.reg.merchant.id, 500)).filter((s) => s.state !== "expired");
      const total = kept.reduce((n, s) => n + s.amountCents, 0);
      assert.ok(total <= 1_000_000, `round ${round}: kept $${total / 100} against a $10,000 day`);
      assert.ok(all.filter((r) => r.status === "fulfilled").length <= kept.length);
    }
  } finally {
    await a.end();
    await b.end();
    await admin.query(`drop database if exists ${name} with (force)`);
    await admin.end();
  }
});
