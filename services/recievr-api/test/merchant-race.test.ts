/**
 * Two servers changing one business's record at the same moment never undo each other: a customer opening a
 * payment link can't bring back an old payout address or a revoked key. Needs a real Postgres.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import { toChecksumAddress } from "@recievr/core";
import { AesGcmSealer, RecievrEngine, SqlStore } from "@recievr/engine";
import { world } from "../../../packages/recievr-engine/test/helpers.js";
import { pgClient } from "../src/runtime.js";

const url = process.env.RECIEVR_TEST_DATABASE_URL;
test("Postgres: links opened on two servers never undo a payout address, a revoked key or each other", { skip: url ? false : "set RECIEVR_TEST_DATABASE_URL to run against a real Postgres" }, async () => {
  const name = `recievr_merchant_${randomBytes(4).toString("hex")}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`create database ${name}`);
  const at = new URL(url!);
  at.pathname = `/${name}`;
  const [a, b] = [pgClient(at.toString()), pgClient(at.toString())];
  try {
    const sealer = new AesGcmSealer([["k1", Buffer.alloc(32, 3)]]);
    const s1 = new SqlStore(a, sealer);
    await s1.migrate();
    const s2 = new SqlStore(b, sealer);
    const w = await world({ store: s1 });
    const one = w.engine;
    const two = new RecievrEngine((one as unknown as { ports: never }).ports, { pepper: "p".repeat(40), checkoutBase: "https://checkout.recievr.test", routers: {}, hotWallets: {} }, s2);
    const id = w.reg.merchant.id;
    const parts = [{ label: "Deposit", amountCents: 5_000 }, { label: "Balance", amountCents: 5_000 }];
    for (let round = 0; round < 5; round++) {
      const links = [];
      for (let i = 0; i < 4; i++) links.push(await one.createLink(id, { label: "Job", reference: `r${round}-${i}`, amountCents: 10_000, once: true, parts, partsTo: "pat@client.example" }));
      const key = await one.issueRestrictedKey(id, { label: "k", scopes: ["sessions:read"] });
      const address = toChecksumAddress(`0x${randomBytes(20).toString("hex")}`);
      const opened = await Promise.all([
        ...links.map((l, i) => (i % 2 ? one : two).openLink(l.id, `10.${round}.0.${i}`)),
        one.changeSettlement(id, address).then(() => null),
        two.revokeRestrictedKey(id, key.key_id).then(() => null),
      ]);
      const m = (await s2.getMerchant(id))!;
      assert.equal(m.settlement.address, address, `round ${round}: the new payout address stands`);
      assert.ok(m.restrictedKeys!.find((k) => k.keyId === key.key_id)!.revokedAt, `round ${round}: the key stays revoked`);
      for (const [i, l] of links.entries()) {
        const sid = new URL((opened[i] as { checkout_url: string }).checkout_url).searchParams.get("session")!;
        assert.deepEqual(m.links!.find((x) => x.id === l.id)!.parts![0]!.tried, [sid], `round ${round}: link ${i} knows its checkout`);
      }
      // The same invoice opened on both servers at once: both checkouts are remembered, so paying either counts.
      const again = links[0]!;
      const st = (await s1.getSession(m.links!.find((x) => x.id === again.id)!.parts![0]!.tried![0]!))!;
      await s1.saveSession({ ...st.value, state: "settled" }, st.version, []);
      const asks = await Promise.allSettled([one.askNextPart(id, again.id), two.askNextPart(id, again.id)]);
      assert.equal(asks.filter((r) => r.status === "fulfilled").length, 1, "one balance, one email");
      const both = await Promise.all([one.openLink(again.id, `11.${round}.0.1`), two.openLink(again.id, `11.${round}.0.2`)]);
      const tried = (await s1.getMerchant(id))!.links!.find((x) => x.id === again.id)!.parts![1]!.tried!;
      for (const o of both) assert.ok(tried.includes(new URL(o.checkout_url).searchParams.get("session")!));
    }
  } finally {
    await a.end();
    await b.end();
    await admin.query(`drop database if exists ${name} with (force)`);
    await admin.end();
  }
});
