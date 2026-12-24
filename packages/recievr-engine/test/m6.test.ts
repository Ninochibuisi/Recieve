/**
 * M6: the outflow pause and reconciliation. Done when a forced difference
 * between the books and the chain pauses payouts.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { settlementAsset } from "@recievr/core";
import { AesGcmSealer, MemoryControlStore, MemoryPayoutStore, MemoryStore, Outflows, PayoutService, Reconciler, SqlControlStore, guardSigner, type EnginePorts, type HoldingsReader, type SqlClient } from "../src/index.js";
import { DEPOSIT_TRON, HOT_ARB, deposit, newCheckout, usdtTron, world } from "./helpers.js";

const usdc = settlementAsset("arbitrum", "USDC");
const TOPUP = "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc";
const DEST = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";

async function m6(holdings?: HoldingsReader) {
  const engineStore = new MemoryStore();
  const w = await world({ store: engineStore });
  const alerts: string[] = [];
  const outflows = new Outflows(new MemoryControlStore(), { now: () => (w.engine as unknown as { ports: EnginePorts }).ports.clock.now(), alert: (s) => alerts.push(s) });
  const ports = (w.engine as unknown as { ports: EnginePorts }).ports;
  ports.signer = guardSigner(ports.signer, outflows);
  const store = new MemoryPayoutStore();
  const svc = new PayoutService(w.engine, { ...ports, deposits: { allocate: async () => ({ address: TOPUP, derivationIndex: 0 }) } }, engineStore, store, { pepper: "p".repeat(40), hotWallets: { arbitrum: HOT_ARB } });
  const key = w.reg.apiKey;
  await svc.topUpAddress(key, "arbitrum");
  await svc.ingestTopUp("arbitrum", TOPUP, { txHash: "0xtop", logIndex: 0, token: usdc.address, amount: 5_000_000_000n, senders: ["0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"], depth: 500, canonical: true, succeeded: true, seenAt: new Date() });
  const reconciler = new Reconciler({ store, outflows, hotWallets: { arbitrum: HOT_ARB }, now: () => ports.clock.now(), ...(holdings ? { holdings } : {}) });
  return { w, svc, key, store, outflows, reconciler, alerts };
}
async function queuedPayout(t: Awaited<ReturnType<typeof m6>>) {
  const d = await t.svc.addDestination(t.key, { chain: "arbitrum", symbol: "USDC", address: DEST });
  t.w.advance(25 * 3600_000);
  const p = await t.svc.createPayout(t.key, { destination_id: d.id, amount: "100", reference: "Supplier" }, "payout-0000001");
  assert.equal(p.status, "queued");
  return p;
}

test("DONE WHEN: Recievr holding less on chain than it owes merchants pauses payouts", async () => {
  let held = 5_000_000_000n;
  const t = await m6(async () => ({ block: 1234, total: held }));
  const p = await queuedPayout(t);
  const clean = await t.reconciler.run();
  assert.equal(clean.ok, true, clean.problems.join("; "));
  assert.equal(clean.checked[0]?.owed, "5000000000");
  // 1,000 USDC leaves the hot wallet without a journal.
  held = 4_000_000_000n;
  const r = await t.reconciler.run();
  assert.equal(r.ok, false);
  assert.match(r.problems[0]!, /at block 1234, Recievr holds 4000000000 of USDC .* owes merchants 5000000000/);
  assert.equal(await t.outflows.paused(), true);
  assert.deepEqual(t.alerts, ["Recievr paused all money going out"]);
  const before = t.w.forwardCalls.length;
  await t.svc.tick();
  assert.equal(t.w.forwardCalls.length, before, "the signer was asked to send while paused");
  assert.equal((await t.svc.getPayout(t.key, p.id)).status, "queued", "the payout waits; it doesn't fail");
});

test("DONE WHEN: a balance changed without a journal pauses payouts", async () => {
  const t = await m6(async () => ({ block: 9, total: 10n ** 12n }));
  await queuedPayout(t);
  assert.equal((await t.reconciler.run()).ok, true);
  t.store.tamper((_rows, bal) => {
    for (const b of bal.values()) b.available += 1_000_000_000n;
  });
  const r = await t.reconciler.run();
  assert.match(r.problems.join("\n"), /in balances but .* in the ledger/);
  assert.equal(await t.outflows.paused(), true);
});

test("reconciliation: a node that can't answer is reported, not treated as a difference", async () => {
  const t = await m6(async () => {
    throw new Error("nodes disagree on holdings at block 77");
  });
  const r = await t.reconciler.run();
  assert.equal(r.ok, true);
  assert.match(r.skipped[0]!, /disagree/);
  assert.equal(await t.outflows.paused(), false);
});

test("pause: one owner, or one stolen session, can't lift it; two different owners within the hour can", async () => {
  let now = Date.parse("2026-12-08T10:00:00Z");
  const alerts: string[] = [];
  const o = new Outflows(new MemoryControlStore(), { now: () => new Date(now), alert: (s) => alerts.push(s) });
  await o.pause("checking a report", "ada@recievr.example");
  assert.deepEqual(await o.voteResume("ada@recievr.example"), { resumed: false, waitingFor: 1 });
  assert.deepEqual(await o.voteResume("ada@recievr.example"), { resumed: false, waitingFor: 1 }, "the same owner twice is still one");
  now += 61 * 60_000;
  assert.equal((await o.voteResume("grace@recievr.example")).resumed, false, "a vote from over an hour ago has lapsed");
  // A new alarm while votes are gathering wipes them.
  await o.pause("reconciliation found a difference", "reconciliation");
  assert.equal((await o.voteResume("ada@recievr.example")).resumed, false);
  assert.equal((await o.voteResume("grace@recievr.example")).resumed, true);
  assert.equal(await o.paused(), false);
  assert.deepEqual(alerts, ["Recievr paused all money going out", "Recievr resumed money going out"]);
});

test("pause: a customer's payment waits instead of failing, then settles once the pause is lifted", async () => {
  const t = await m6();
  const s = await newCheckout(t.w);
  await t.w.engine.quote(s.client_token, { chain: "tron", token: usdtTron.address, mode: "deposit" });
  await t.outflows.pause("drill", "ada@recievr.example");
  await t.w.engine.ingestDeposit("tron", DEPOSIT_TRON, deposit({ depth: 99 }));
  for (let i = 0; i < 3; i++) await t.w.engine.tick();
  assert.equal(t.w.signerCalls.length, 0, "nothing reached the signer");
  const held = await t.w.engine.checkout(s.client_token);
  assert.ok(!["failed", "pipeline_failed"].includes(held.state), held.state);
  await t.outflows.voteResume("ada@recievr.example");
  await t.outflows.voteResume("grace@recievr.example");
  await t.w.engine.tick();
  assert.ok(t.w.signerCalls.length > 0, "the payment moved once the pause was lifted");
});

test("pause: putting an old 'not paused' record back in the database doesn't lift it", async () => {
  const db = new PGlite();
  const sql: SqlClient = { query: (q, p) => db.query(q, p ?? []) as never, transaction: (fn) => db.transaction((tx) => fn({ query: (q, p) => tx.query(q, p ?? []) as never, transaction: () => Promise.reject(new Error("nested")) })) };
  const store = new SqlControlStore(sql, new AesGcmSealer([["k1", randomBytes(32)]]));
  await store.migrate();
  const o = new Outflows(store, { now: () => new Date() });
  await o.pause("first", "ada@recievr.example");
  await o.voteResume("ada@recievr.example");
  await o.voteResume("grace@recievr.example");
  const open = (await db.query<{ version: number; sealed: string }>("select version, sealed from recievr_controls")).rows[0]!;
  await o.pause("second", "reconciliation");
  assert.equal(await o.paused(), true);
  await db.query("update recievr_controls set version = $1, sealed = $2", [open.version, open.sealed]);
  assert.equal(await o.paused(), true, "an older record read back keeps money paused");
  await db.query("update recievr_controls set sealed = 'forged'");
  assert.equal(await o.paused(), true, "an unreadable switch keeps money paused");
});

test("DONE WHEN: using a decoy key pauses money going out, and the caller can't tell it apart from a wrong key", async () => {
  const t = await m6();
  await queuedPayout(t);
  const decoy = "rcsk_test_Dec0yKeyAbcd_" + "x".repeat(43);
  const wrong = "rcsk_test_WrongKeyAbcd_" + "x".repeat(43);
  const cfg = (t.w.engine as unknown as { cfg: { decoyKeyIds?: string[]; onDecoy?: (id: string) => void } }).cfg;
  cfg.decoyKeyIds = ["Dec0yKeyAbcd"];
  cfg.onDecoy = (id) => void t.outflows.pause(`a decoy API key (${id}) was used`, "decoy key");
  const answer = async (k: string) => t.w.engine.authenticate(k).then(() => "accepted", (e: Error & { code?: string }) => `${e.code}: ${e.message}`);
  assert.equal(await answer(wrong), await answer(decoy), "same answer as any wrong key");
  assert.equal(await t.outflows.paused(), true);
  const before = t.w.forwardCalls.length;
  await t.svc.tick();
  assert.equal(t.w.forwardCalls.length, before, "nothing was sent after the decoy was used");
  assert.match((await t.outflows.state()).reason, /decoy API key \(Dec0yKeyAbcd\)/);
});

test("pause: covers every way money leaves, Bitcoin payouts included", async () => {
  const o = new Outflows(new MemoryControlStore(), { now: () => new Date(), alert: () => {} });
  const calls: string[] = [];
  const raw = {
    convert: async () => (calls.push("convert"), { txHash: "0x1" }),
    forward: async () => (calls.push("forward"), { txHash: "0x2" }),
    collect: async () => (calls.push("collect"), { txHash: "0x3" }),
    flush: async () => (calls.push("flush"), { txHash: "0x4" }),
    sweep: async () => (calls.push("sweep"), { txHash: "ab".repeat(32), merchantAmount: 1n, networkFee: 1n }),
  } as unknown as EnginePorts["signer"];
  const g = guardSigner(raw, o) as Required<EnginePorts["signer"]>;
  await o.pause("checking a report", "ada@recievr.example");
  const ask = [g.convert({} as never), g.forward({} as never), g.collect({} as never), g.flush({} as never), g.sweep({} as never)];
  for (const r of ask) await assert.rejects(r, /paused/);
  assert.deepEqual(calls, [], "nothing reached the signer while paused");
});
