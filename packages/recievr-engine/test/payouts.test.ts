import assert from "node:assert/strict";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { settlementAsset, toChecksumAddress, type DepositTransfer } from "@recievr/core";
import { AesGcmSealer, EngineError, MemoryPayoutStore, MemoryStore, PayoutService, SqlPayoutStore, SqlStore, type PayoutStore, type SqlClient } from "../src/index.js";
import { HOT_ARB, world } from "./helpers.js";

const usdc = settlementAsset("arbitrum", "USDC");
const TOPUP = "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc";
const DEST = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";

function pglite(db: PGlite): SqlClient {
  const wrap = (q: Pick<PGlite, "query">): SqlClient => ({
    query: (text, params) => q.query(text, params ?? []) as never,
    transaction: (fn) => db.transaction((tx) => fn(wrap(tx as unknown as PGlite))),
  });
  return wrap(db);
}

async function setup(kind: "memory" | "sql") {
  let store: PayoutStore;
  let engineStore;
  if (kind === "sql") {
    const db = new PGlite();
    const sealer = new AesGcmSealer([["k1", Buffer.alloc(32, 7)]]); // production runs encrypted, so the tests do too
    const es = new SqlStore(pglite(db), sealer);
    await es.migrate();
    const ps = new SqlPayoutStore(pglite(db), sealer);
    await ps.migrate();
    store = ps;
    engineStore = es;
  } else {
    store = new MemoryPayoutStore();
    engineStore = new MemoryStore();
  }
  const w = await world({ store: engineStore });
  const ports = (w.engine as unknown as { ports: ConstructorParameters<typeof PayoutService>[1] }).ports;
  // Top-up addresses come from the deposit allocator; give this test a fixed EVM one.
  const svc = new PayoutService(w.engine, { ...ports, deposits: { allocate: async () => ({ address: TOPUP, derivationIndex: 0 }) } }, engineStore, store, {
    pepper: "p".repeat(40),
    hotWallets: { arbitrum: HOT_ARB },
    approvalAboveCents: 100_000, // $1,000
  });
  return { w, svc, key: w.reg.apiKey };
}

const topup = (over: Partial<DepositTransfer> = {}): DepositTransfer => ({
  txHash: "0xtop1",
  logIndex: 0,
  token: usdc.address,
  amount: 5_000_000_000n, // 5,000 USDC
  senders: ["0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"],
  depth: 500,
  canonical: true,
  succeeded: true,
  seenAt: new Date(),
  ...over,
});

for (const kind of ["memory", "sql"] as const) {
  test(`${kind}: destinations must pass checksums, can't look like known ones, and are locked for 24 hours`, async () => {
    const { w, svc, key } = await setup(kind);
    await assert.rejects(svc.addDestination(key, { chain: "arbitrum", symbol: "USDC", address: DEST.toLowerCase() }), /checksum/);
    await assert.rejects(svc.addDestination(key, { chain: "arbitrum", symbol: "ARB", address: DEST }), /USDC or USDT/);
    const d = await svc.addDestination(key, { chain: "arbitrum", symbol: "USDC", address: DEST, label: "Treasury" });
    assert.ok(new Date(d.usableFrom).getTime() - w.now().getTime() === 24 * 3600_000);
    await assert.rejects(svc.addDestination(key, { chain: "arbitrum", symbol: "USDC", address: "0x90F79bf6EB2c4f870365E785982E1f101E93b906" }), /already/);
    // shares the first and last characters with the existing destination
    await assert.rejects(svc.addDestination(key, { chain: "arbitrum", symbol: "USDC", address: toChecksumAddress("0x90f79000000000000000000000000000000fb906") }), /looks like one you already use/);
  });

  test(`${kind}: the balance is credited only by real, deep, succeeded top-ups, and only once`, async () => {
    const { svc, key } = await setup(kind);
    const { address } = await svc.topUpAddress(key, "arbitrum");
    assert.equal(await svc.ingestTopUp("arbitrum", address, topup({ succeeded: false })), "ignored", "fake deposit");
    assert.equal(await svc.ingestTopUp("arbitrum", address, topup({ token: "0x1111111111111111111111111111111111111111" })), "ignored", "fake token");
    assert.equal(await svc.ingestTopUp("arbitrum", address, topup({ depth: 3 })), "pending");
    assert.equal(await svc.ingestTopUp("arbitrum", address, topup()), "credited");
    assert.equal(await svc.ingestTopUp("arbitrum", address, topup()), "ignored", "a replayed transfer is not credited twice");
    assert.equal(await svc.ingestTopUp("arbitrum", "0x0000000000000000000000000000000000000001", topup({ txHash: "0xother" })), "ignored", "not our address");
    const b = await svc.balance(key);
    assert.equal(b[0]?.available, 5_000_000_000n);
  });

  test(`${kind}: payouts reserve atomically, so two at once can't overspend`, async () => {
    const { w, svc, key } = await setup(kind);
    const { address } = await svc.topUpAddress(key, "arbitrum");
    await svc.ingestTopUp("arbitrum", address, topup({ amount: 1_000_000_000n })); // 1,000 USDC
    const d = await svc.addDestination(key, { chain: "arbitrum", symbol: "USDC", address: DEST });
    await assert.rejects(svc.createPayout(key, { destination_id: d.id, amount: "10", reference: "early" }, "idem-early-1"), /can receive payouts from/);
    w.advance(25 * 3600_000);
    const results = await Promise.allSettled([
      svc.createPayout(key, { destination_id: d.id, amount: "600", reference: "A" }, "idem-race-A"),
      svc.createPayout(key, { destination_id: d.id, amount: "600", reference: "B" }, "idem-race-B"),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.match(String((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason), /not enough available balance/);
    const b = (await svc.balance(key))[0]!;
    assert.deepEqual([b.available, b.reserved], [400_000_000n, 600_000_000n]);
  });

  test(`${kind}: large payouts need the separate approval key`, async () => {
    const { w, svc, key } = await setup(kind);
    const { address } = await svc.topUpAddress(key, "arbitrum");
    await svc.ingestTopUp("arbitrum", address, topup());
    const d = await svc.addDestination(key, { chain: "arbitrum", symbol: "USDC", address: DEST });
    w.advance(25 * 3600_000);
    const p = await svc.createPayout(key, { destination_id: d.id, amount: "2500", reference: "Supplier" }, "idem-big-0001");
    assert.equal(p.status, "pending_approval");
    const approval = await svc.issueApprovalKey(key);
    await assert.rejects(svc.approvePayout(key, "rcak_wrong", p.id), (e) => e instanceof EngineError && e.code === "UNAUTHORIZED");
    assert.equal((await svc.approvePayout(key, approval, p.id)).status, "queued");
    const small = await svc.createPayout(key, { destination_id: d.id, amount: "25.50", reference: "Refund" }, "idem-small-001");
    assert.equal(small.status, "queued");
    assert.equal(small.amount, 25_500_000n);
  });

  test(`${kind}: the signer sends, the chain confirms, the merchant is told`, async () => {
    const { w, svc, key } = await setup(kind);
    const { address } = await svc.topUpAddress(key, "arbitrum");
    await svc.ingestTopUp("arbitrum", address, topup());
    const d = await svc.addDestination(key, { chain: "arbitrum", symbol: "USDC", address: DEST });
    w.advance(25 * 3600_000);
    const p = await svc.createPayout(key, { destination_id: d.id, amount: "120", reference: "Order refund 77" }, "idem-send-001");
    await svc.tick();
    assert.equal((await svc.getPayout(key, p.id)).status, "sent");
    assert.ok(w.signerCalls.some((c) => c.startsWith(`forward:payout:${p.id}:${DEST}:120000000`)));
    // Someone else's transfer to the same address doesn't confirm it.
    await svc.ingestPayoutTransfer(p.id, { chain: "arbitrum", txHash: "0xnotours", logIndex: 0, token: usdc.address, from: HOT_ARB, to: DEST, amount: 120_000_000n, depth: 999, canonical: true, succeeded: true });
    await svc.tick();
    assert.equal((await svc.getPayout(key, p.id)).status, "sent");
    await svc.ingestPayoutTransfer(p.id, { chain: "arbitrum", txHash: "0xfwd1", logIndex: 0, token: usdc.address, from: HOT_ARB, to: DEST, amount: 120_000_000n, depth: 999, canonical: true, succeeded: true });
    await svc.tick();
    assert.equal((await svc.getPayout(key, p.id)).status, "confirmed");
    const b = (await svc.balance(key))[0]!;
    assert.deepEqual([b.available, b.reserved], [4_880_000_000n, 0n]);
    await w.engine.tick(); // delivers webhooks
    assert.ok(w.sent.map((h) => JSON.parse(h.body).type).includes("payout.sent"));
  });

  test(`${kind}: a payout the signer keeps refusing fails and the money comes back`, async () => {
    const { w, svc, key } = await setup(kind);
    const { address } = await svc.topUpAddress(key, "arbitrum");
    await svc.ingestTopUp("arbitrum", address, topup({ amount: 100_000_000n }));
    const d = await svc.addDestination(key, { chain: "arbitrum", symbol: "USDC", address: DEST });
    w.advance(25 * 3600_000);
    // swap in a signer that refuses
    (svc as unknown as { ports: { signer: { forward: () => Promise<never> } } }).ports.signer = { forward: async () => Promise.reject(new Error("policy: above daily cap")) } as never;
    const p = await svc.createPayout(key, { destination_id: d.id, amount: "100", reference: "x" }, "idem-fail-001");
    for (let i = 0; i < 6; i++) await svc.tick();
    assert.equal((await svc.getPayout(key, p.id)).status, "failed");
    const b = (await svc.balance(key))[0]!;
    assert.deepEqual([b.available, b.reserved], [100_000_000n, 0n]);
  });

  test(`${kind}: the same idempotency key returns the same payout; a different body is refused`, async () => {
    const { w, svc, key } = await setup(kind);
    const { address } = await svc.topUpAddress(key, "arbitrum");
    await svc.ingestTopUp("arbitrum", address, topup());
    const d = await svc.addDestination(key, { chain: "arbitrum", symbol: "USDC", address: DEST });
    w.advance(25 * 3600_000);
    const a = await svc.createPayout(key, { destination_id: d.id, amount: "10", reference: "r" }, "idem-same-001");
    const b = await svc.createPayout(key, { destination_id: d.id, amount: "10", reference: "r" }, "idem-same-001");
    assert.equal(a.id, b.id);
    await assert.rejects(svc.createPayout(key, { destination_id: d.id, amount: "11", reference: "r" }, "idem-same-001"), /different payout/);
    assert.equal((await svc.balance(key))[0]!.reserved, 10_000_000n, "reserved once, not twice");
  });
}
