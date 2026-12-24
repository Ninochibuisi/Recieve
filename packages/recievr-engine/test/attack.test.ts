/**
 * Attack round 5: money. Each test is an attack that worked, or one that was
 * tried and held. See docs/recievr-pentest.md.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { settlementAsset } from "@recievr/core";
import { AesGcmSealer, MemoryPayoutStore, MemoryStore, PayoutService, SqlPayoutStore, type SqlClient } from "../src/index.js";
import { DEPOSIT_TRON, HOT_ARB, deposit, newCheckout, usdtTron, world } from "./helpers.js";

test("depeg: a stablecoin that lost its peg after the quote is never counted at a full dollar", async () => {
  const parity: Record<string, number> = { USDT: 2 };
  const w = await world({ parityBps: parity });
  const s = await newCheckout(w);
  const q = await w.engine.quote(s.client_token, { chain: "tron", token: usdtTron.address, mode: "deposit" });
  const lockedUntil = new Date(q.quote?.expiresAt as string);
  // USDT falls to $0.85. The attacker waits for the locked price to end, then pays 129 cheap USDT.
  parity.USDT = -1500;
  await w.engine.ingestDeposit("tron", DEPOSIT_TRON, deposit({ depth: 99, seenAt: new Date(lockedUntil.getTime() + 1000) }));
  await w.engine.tick();
  const v = await w.engine.checkout(s.client_token);
  assert.ok(!["paid", "converting", "forwarding", "settled"].includes(v.state), `129 cheap USDT settled a $129 order at par (${v.state})`);
});

test("address poisoning: a transfer of nothing to a checkout's address is ignored and never locks the checkout", async () => {
  const w = await world();
  const s = await newCheckout(w);
  await w.engine.quote(s.client_token, { chain: "tron", token: usdtTron.address, mode: "deposit" });
  assert.equal(await w.engine.ingestDeposit("tron", DEPOSIT_TRON, deposit({ txHash: "zero1", amount: 0n, depth: 99 })), false);
  await w.engine.tick();
  const v = await w.engine.checkout(s.client_token);
  assert.equal(v.state, "awaiting_payment");
  // The customer can still change coin: no payment has been seen.
  await w.engine.quote(s.client_token, { chain: "tron", token: usdtTron.address, mode: "deposit" });
});

test("flooding: a checkout records at most 50 transfers; more are left for a person, the real payment still counts", async () => {
  const store = new MemoryStore();
  const w = { ...(await world({ store })), store };
  const s = await newCheckout(w);
  await w.engine.quote(s.client_token, { chain: "tron", token: usdtTron.address, mode: "deposit" });
  for (let i = 0; i < 49; i++) await w.engine.ingestDeposit("tron", DEPOSIT_TRON, deposit({ txHash: `dust${i}`, amount: 1n, depth: 99 }));
  assert.equal(await w.engine.ingestDeposit("tron", DEPOSIT_TRON, deposit({ txHash: "real", depth: 99 })), true);
  await w.engine.ingestDeposit("tron", DEPOSIT_TRON, deposit({ txHash: "dust-late", amount: 1n, depth: 99 }));
  const st = await w.store.getSession(s.id);
  assert.equal(st?.value.deposits.length, 50);
  assert.ok(st?.value.notes.some((n) => n.includes("more than 50 transfers")));
  // An update to a transfer already recorded (deeper, or taken back) is never dropped.
  await w.engine.ingestDeposit("tron", DEPOSIT_TRON, deposit({ txHash: "real", depth: 100, canonical: false }));
  assert.equal((await w.store.getSession(s.id))?.value.deposits.find((d) => d.txHash === "real")?.canonical, false);
});

/* ---------- payouts ---------- */

const usdcArb = settlementAsset("arbitrum", "USDC");
const TOPUP = "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc";
const DEST = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";

async function payoutWorld(limits: { dailyMaxCents?: number } = {}) {
  const engineStore = new MemoryStore();
  const w = await world({ store: engineStore });
  const ports = (w.engine as unknown as { ports: ConstructorParameters<typeof PayoutService>[1] }).ports;
  const svc = new PayoutService(w.engine, { ...ports, deposits: { allocate: async () => ({ address: TOPUP, derivationIndex: 0 }) } }, engineStore, new MemoryPayoutStore(), { pepper: "p".repeat(40), hotWallets: { arbitrum: HOT_ARB }, ...limits });
  const key = w.reg.apiKey;
  await svc.topUpAddress(key, "arbitrum");
  await svc.ingestTopUp("arbitrum", TOPUP, { txHash: "0xtop", logIndex: 0, token: usdcArb.address, amount: 5_000_000_000n, senders: ["0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"], depth: 500, canonical: true, succeeded: true, seenAt: new Date() });
  return { w, svc, key };
}

test("payouts: dust can't slip under the 24-hour limit by rounding to zero cents", async () => {
  const { w, svc, key } = await payoutWorld({ dailyMaxCents: 1_000 }); // ten dollars a day
  const d = await svc.addDestination(key, { chain: "arbitrum", symbol: "USDC", address: DEST });
  w.advance(25 * 3600_000);
  let made = 0;
  for (let i = 0; i < 1_500; i++) {
    try {
      await svc.createPayout(key, { destination_id: d.id, amount: "0.009999", reference: `dust ${i}` }, `dust-payout-${String(i).padStart(5, "0")}`);
      made++;
    } catch {
      break;
    }
  }
  const moved = made * 9_999; // base units
  assert.ok(moved <= 10_000_000, `${made} dust payouts moved ${moved} units past a 10 dollar daily limit`);
});

test("payouts: many payouts at the same moment can't pass the 24-hour limit together", async () => {
  const { w, svc, key } = await payoutWorld({ dailyMaxCents: 10_000 }); // a hundred dollars a day
  const d = await svc.addDestination(key, { chain: "arbitrum", symbol: "USDC", address: DEST });
  w.advance(25 * 3600_000);
  const all = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => svc.createPayout(key, { destination_id: d.id, amount: "50", reference: `burst ${i}` }, `burst-payout-${String(i).padStart(5, "0")}`)));
  const made = all.filter((r) => r.status === "fulfilled").length;
  assert.ok(made <= 2, `${made} payouts of $50 went through a $100 day`);
  const live = (await svc.overviewFor(w.reg.merchant.id)).payouts.filter((p) => !["cancelled", "failed"].includes(p.status));
  assert.ok(live.reduce((n, p) => n + p.amountCents, 0) <= 10_000, "what stays is within the day");
  const bal = (await svc.overviewFor(w.reg.merchant.id)).balances.find((b) => b.symbol === "USDC")!;
  assert.equal(bal.reserved, BigInt(live.length) * 50_000_000n, "money held back only for payouts that stayed");
});

test("payouts: Recievr's own wallets can't be payout destinations", async () => {
  const { svc, key } = await payoutWorld();
  await assert.rejects(svc.addDestination(key, { chain: "arbitrum", symbol: "USDC", address: HOT_ARB }));
  await assert.rejects(svc.addDestination(key, { chain: "arbitrum", symbol: "USDC", address: TOPUP }));
});

test("payouts: a checkout's deposit address can't be a payout destination, so payout money can't pay someone's order", async () => {
  const { w, svc, key } = await payoutWorld();
  const s = await newCheckout(w);
  const q = await w.engine.quote(s.client_token, { chain: "tron", token: usdtTron.address, mode: "deposit" });
  const address = (q.quote as { depositAddress: string }).depositAddress;
  assert.equal(address, DEPOSIT_TRON);
  await assert.rejects(svc.addDestination(key, { chain: "tron", symbol: "USDT", address }), /Recievr's own/);
});

/* ---------- someone who can write to the database, but has no data key ---------- */

function pglite(db: PGlite): SqlClient {
  const wrap = (q: Pick<PGlite, "query">): SqlClient => ({
    query: (text, params) => q.query(text, params ?? []) as never,
    transaction: (fn) => db.transaction((tx) => fn(wrap(tx as unknown as PGlite))),
  });
  return wrap(db);
}

const destination = (merchantId: string, id: string, address: string) => ({ id, merchantId, chain: "arbitrum" as const, token: usdcArb.address, symbol: "USDC", address, label: "Treasury", confirmedAt: new Date(0) });

test("database writer: copying their own payout address into a victim's row doesn't open", async () => {
  const db = new PGlite();
  const ps = new SqlPayoutStore(pglite(db), new AesGcmSealer([["k1", randomBytes(32)]]));
  await ps.migrate();
  await ps.putDestination(destination("mer_victim", "dst_v", DEST));
  await ps.putDestination(destination("mer_attacker", "dst_a", "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"));
  // Paste the attacker's sealed record over the victim's, and as a new victim row.
  await db.query(`update recievr_destinations set data = (select data from recievr_destinations where id = 'dst_a') where id = 'dst_v'`);
  await assert.rejects(ps.destinations("mer_victim"), /changed or moved/);
  await db.query(`update recievr_destinations set merchant_id = 'mer_victim' where id = 'dst_a'`);
  await assert.rejects(ps.destinations("mer_victim"), /changed or moved/);
});

test("database writer: a hand-written, unencrypted record is refused", async () => {
  const db = new PGlite();
  const ps = new SqlPayoutStore(pglite(db), new AesGcmSealer([["k1", randomBytes(32)]]));
  await ps.migrate();
  const forged = JSON.stringify({ ...destination("mer_victim", "dst_x", "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"), confirmedAt: new Date(0).toISOString() });
  await db.query(`insert into recievr_destinations (id, merchant_id, data) values ('dst_x', 'mer_victim', $1::jsonb)`, [forged]);
  await assert.rejects(ps.destinations("mer_victim"), /isn't encrypted/);
});

test("database writer: changing a top-up address's owner doesn't redirect the money", async () => {
  const db = new PGlite();
  const ps = new SqlPayoutStore(pglite(db), new AesGcmSealer([["k1", randomBytes(32)]]));
  await ps.migrate();
  await ps.setTopUpAddress(`arbitrum:${TOPUP.toLowerCase()}`, "mer_victim");
  assert.equal(await ps.topUpOwner(`arbitrum:${TOPUP.toLowerCase()}`), "mer_victim");
  await db.query(`update recievr_topups set merchant_id = 'mer_attacker'`);
  await assert.rejects(ps.topUpOwner(`arbitrum:${TOPUP.toLowerCase()}`));
});

test("sealer: tampered, truncated and odd-shaped records never open", () => {
  const s = new AesGcmSealer([["k1", randomBytes(32)]]);
  const good = s.seal("secret", "row:1");
  assert.equal(s.open(good, "row:1"), "secret");
  assert.throws(() => s.open(good, "row:2"));
  assert.throws(() => s.open(good));
  const box = JSON.parse(good);
  for (const bad of [{ ...box, tag: Buffer.alloc(4).toString("base64") }, { ...box, iv: "" }, { ...box, ct: 5 }, { ...box, v: 0 }, { $enc: "k1" }, null, "x"]) {
    assert.throws(() => s.open(JSON.stringify(bad), "row:1"));
  }
  assert.throws(() => s.open("not json"));
});
