import assert from "node:assert/strict";
import { test } from "node:test";
import { findVerified, SignerPending, type SignerPort } from "@recievr/core";
import { MemoryRevenueStore, RevenueService, earningOf } from "../src/index.js";
import { HOT, MERCHANT, sandboxWorld } from "./sandbox-world.js";

const usdc = findVerified("arbitrum", "0xaf88d065e77c8cC2239327C5EDb3A432268e5831")!;
const TREASURY = "0x976EA74026E726554dB657fA54763abd0C3a0aa9";

async function setup(opts: { minimumDollars?: number; signer?: (s: SignerPort) => SignerPort } = {}) {
  const w = await sandboxWorld();
  const revenue = new MemoryRevenueStore();
  let n = 0;
  const failed: string[] = [];
  const svc = new RevenueService(w.store, revenue, opts.signer ? opts.signer(w.chain.signer) : w.chain.signer, {
    treasuries: { arbitrum: TREASURY },
    hotWallets: { arbitrum: HOT },
    minimumDollars: opts.minimumDollars ?? 1,
    maxSignerAttempts: 3,
    now: () => new Date(),
    id: () => `swp_${++n}`,
    lookup: (c, h) => w.chain.transfersInTx(c, h),
    onFailed: (s) => void failed.push(s.id),
  });
  const p = await w.project();
  const pay = async () => w.sim.simulate(p.apiKey, (await w.checkout(p.apiKey)).id, "paid");
  return { w, svc, revenue, pay, failed };
}

test("each settled payment's fee is recorded once, and the report says where it sits", async () => {
  const { w, svc, pay } = await setup();
  const a = await pay();
  const b = await pay();
  assert.equal(await svc.sync(), 2);
  assert.equal(await svc.sync(), 0, "running again adds nothing");
  const fees = [a, b].map((s) => s.quote!.payAmount - (s.quote!.payAmount * 9900n) / 10000n);
  const r = await svc.report(new Date(0));
  assert.equal(r.payments, 2);
  assert.deepEqual(r.totals, [{ chain: "arbitrum", symbol: "USDC", decimals: 6, inTreasury: 0n, heldInWallets: fees[0]! + fees[1]!, moving: 0n }]);
  assert.equal(w.chain.balanceOf("arbitrum", usdc.address, HOT), fees[0]! + fees[1]!, "the report matches what the wallet holds");
});

test("a sweep moves exactly the fees to the treasury, counts it only once the chain shows it, and never twice", async () => {
  const { w, svc, pay } = await setup();
  await pay();
  await pay();
  await svc.sync();
  const before = w.chain.balanceOf("arbitrum", usdc.address, HOT);
  const merchantBefore = w.chain.balanceOf("arbitrum", usdc.address, MERCHANT);

  const dry = await svc.plan();
  assert.equal(dry.moves.length, 1);
  assert.equal(dry.moves[0]!.amount, before);
  assert.equal(dry.moves[0]!.payments, 2);
  assert.equal(w.chain.balanceOf("arbitrum", usdc.address, TREASURY), 0n, "planning moves nothing");

  const started = await svc.start();
  assert.equal(started.length, 1);
  assert.deepEqual(await svc.start(), [], "the same fees can't be taken by a second move");
  await svc.tick(); // sent
  await svc.tick(); // confirmed from the chain
  assert.equal(w.chain.balanceOf("arbitrum", usdc.address, TREASURY), before);
  assert.equal(w.chain.balanceOf("arbitrum", usdc.address, HOT), 0n);
  assert.equal(w.chain.balanceOf("arbitrum", usdc.address, MERCHANT), merchantBefore, "no merchant money moved");
  const r = await svc.report(new Date(0));
  assert.equal(r.totals[0]!.inTreasury, before);
  assert.equal(r.totals[0]!.heldInWallets, 0n);
  assert.equal((await svc.plan()).moves.length, 0);
});

test("fees under the minimum wait; a chain without a treasury keeps its fees and says so", async () => {
  const { svc, pay } = await setup({ minimumDollars: 1_000 });
  await pay();
  await svc.sync();
  const p = await svc.plan();
  assert.equal(p.moves.length, 0);
  assert.equal(p.waiting.length, 1);
  assert.deepEqual(await svc.start(), []);
});

test("the stop switch holds a move; a signer that keeps failing gives the fees back for a later move", async () => {
  let mode: "pending" | "fail" | "ok" = "pending";
  const { w, svc, pay, failed } = await setup({
    minimumDollars: 0,
    signer: (real) => ({
      ...real,
      forward: async (plan) => {
        if (mode === "pending") throw new SignerPending("money going out is paused", "paused");
        if (mode === "fail") throw new Error("refused");
        return real.forward(plan);
      },
    }),
  });
  await pay();
  await svc.sync();
  await svc.start();
  for (let i = 0; i < 5; i++) await svc.tick();
  assert.equal(w.chain.balanceOf("arbitrum", usdc.address, TREASURY), 0n, "paused: nothing moved, nothing given up");
  mode = "fail";
  for (let i = 0; i < 3; i++) await svc.tick();
  assert.equal(failed.length, 1);
  assert.equal((await svc.plan()).moves.length, 1, "the fees are free to move again");
  mode = "ok";
  await svc.start();
  await svc.tick();
  await svc.tick();
  assert.ok(w.chain.balanceOf("arbitrum", usdc.address, TREASURY) > 0n);
});

test("the treasury can't be the hot wallet, and only settled payments earn", async () => {
  const w = await sandboxWorld();
  assert.throws(() => new RevenueService(w.store, new MemoryRevenueStore(), w.chain.signer, { treasuries: { arbitrum: HOT }, hotWallets: { arbitrum: HOT }, minimumDollars: 1, maxSignerAttempts: 3, now: () => new Date(), id: () => "x", lookup: async () => [] }), /can't be the hot wallet/);
  const p = await w.project();
  const c = await w.checkout(p.apiKey);
  const s = (await w.store.getSession(c.id))!.value;
  assert.equal(earningOf(s, { arbitrum: HOT }), null);
});
