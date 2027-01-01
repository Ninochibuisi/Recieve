import assert from "node:assert/strict";
import { test } from "node:test";
import { settlementAsset } from "@recievr/core";
import { EngineError, RecievrEngine, SANDBOX_PAYER, SandboxChain, SIMULATED_OUTCOMES } from "../src/index.js";
import { HOT, MERCHANT, sandboxWorld } from "./sandbox-world.js";

const usdc = settlementAsset("arbitrum", "USDC");

test("a live engine can't be made a sandbox, and outside the sandbox every sandbox call is 'not found'", async () => {
  assert.throws(() => new RecievrEngine({} as never, { pepper: "p".repeat(40), checkoutBase: "https://x", routers: {}, hotWallets: {}, livemode: true, sandbox: true }), /live engine can't be a sandbox/);
  const w = await sandboxWorld({ sandbox: false });
  const p = await w.project();
  const c = await w.checkout(p.apiKey);
  for (const call of [() => w.engine.sandboxSession(p.apiKey, c.id), () => w.sim.simulate(p.apiKey, c.id, "paid"), () => w.engine.sandboxExpire(p.apiKey, c.id)]) {
    await assert.rejects(call, (e) => e instanceof EngineError && e.code === "NOT_FOUND");
  }
  assert.equal((await w.engine.session(c.id))!.state, "open", "nothing changed");
});

test("simulated paid: the same checks, states and webhooks as live, ending with the merchant paid", async () => {
  const w = await sandboxWorld();
  const p = await w.project();
  const c = await w.checkout(p.apiKey);
  const s = await w.sim.simulate(p.apiKey, c.id, "paid");
  assert.equal(s.state, "settled");
  assert.deepEqual(s.history.map((h) => h.state), ["open", "awaiting_payment", "paid", "converting", "forwarding", "settled"]);
  assert.deepEqual(w.events(), ["checkout.session.completed", "payout.settled"]);
  // The money moved on the simulated chain exactly as it would: deposit address emptied, merchant paid less the fee.
  assert.equal(w.chain.balanceOf("arbitrum", usdc.address, s.quote!.depositAddress!), 0n);
  const paid = w.chain.balanceOf("arbitrum", usdc.address, MERCHANT);
  assert.equal(paid, (s.quote!.payAmount * 9900n) / 10000n);
  assert.equal(w.chain.balanceOf("arbitrum", usdc.address, HOT), s.quote!.payAmount - paid, "the fee stays in the wallet");
});

test("each outcome ends where a real one would", async () => {
  const expect: Record<(typeof SIMULATED_OUTCOMES)[number], { state: string; events: string[] }> = {
    paid: { state: "settled", events: ["checkout.session.completed", "payout.settled"] },
    overpaid: { state: "settled", events: ["checkout.session.completed", "payout.settled"] },
    underpaid: { state: "underpaid", events: ["checkout.session.payment_detected", "checkout.session.underpaid"] },
    expired: { state: "expired", events: ["checkout.session.expired"] },
    reorged: { state: "awaiting_payment", events: ["checkout.session.payment_detected"] },
    held: { state: "held", events: ["checkout.session.held"] },
    wrong_network: { state: "settled", events: ["project.payout_address_changed", "checkout.session.completed", "payout.settled"] },
  };
  for (const outcome of SIMULATED_OUTCOMES) {
    const w = await sandboxWorld();
    const p = await w.project();
    if (outcome === "wrong_network") await w.engine.setNetworkPayouts(p.merchant.id, ["base"], MERCHANT);
    const c = await w.checkout(p.apiKey);
    const s = await w.sim.simulate(p.apiKey, c.id, outcome);
    assert.equal(s.state, expect[outcome].state, outcome);
    assert.deepEqual(w.events(), expect[outcome].events, outcome);
  }
});

test("overpaid reports the extra; underpaid reports the shortfall", async () => {
  const w = await sandboxWorld();
  const p = await w.project();
  await w.sim.simulate(p.apiKey, (await w.checkout(p.apiKey)).id, "overpaid");
  await w.sim.simulate(p.apiKey, (await w.checkout(p.apiKey)).id, "underpaid");
  const data = w.sent.map((h) => JSON.parse(h.body)).filter((e) => e.type === "checkout.session.completed" || e.type === "checkout.session.underpaid").map((e) => e.data);
  assert.equal(data[0].overpaid_cents, 1290);
  assert.equal(data[1].shortfall_cents, 6450);
});

test("a project can only simulate its own checkouts, once each, with a known outcome", async () => {
  const w = await sandboxWorld();
  const a = await w.project("A");
  const b = await w.project("B");
  const c = await w.checkout(a.apiKey);
  await assert.rejects(() => w.sim.simulate(b.apiKey, c.id, "paid"), (e) => e instanceof EngineError && e.code === "NOT_FOUND");
  await assert.rejects(() => w.sim.simulate("rcsk_test_nope", c.id, "paid"), (e) => e instanceof EngineError && e.code === "UNAUTHORIZED");
  await assert.rejects(() => w.sim.simulate(a.apiKey, c.id, "stolen" as never), (e) => e instanceof EngineError && e.code === "INVALID_REQUEST");
  await w.sim.simulate(a.apiKey, c.id, "paid");
  await assert.rejects(() => w.sim.simulate(a.apiKey, c.id, "paid"), (e) => e instanceof EngineError && e.code === "SESSION_CLOSED");
});

test("in the sandbox a new payout address is usable at once, and the change is still announced", async () => {
  const w = await sandboxWorld();
  const p = await w.project();
  await w.engine.changeSettlement(p.merchant.id, "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC");
  await w.engine.tick();
  assert.ok(w.events().includes("project.payout_address_changed"));
  const s = await w.sim.simulate(p.apiKey, (await w.checkout(p.apiKey)).id, "paid");
  assert.equal(s.state, "settled");
  assert.ok(w.chain.balanceOf("arbitrum", usdc.address, "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC") > 0n);
});

test("the simulated chain refuses to move money an address doesn't hold, like a real one", async () => {
  const chain = new SandboxChain({ arbitrum: HOT });
  assert.throws(() => chain.record("arbitrum", [{ token: usdc.address, from: HOT, to: MERCHANT, amount: 1n }]), /doesn't hold enough/);
  const { txHash } = chain.record("arbitrum", [{ token: usdc.address, from: SANDBOX_PAYER, to: HOT, amount: 5n }]);
  assert.equal((await chain.transfersInTx("arbitrum", txHash))[0]!.canonical, true);
  chain.reorg("arbitrum", txHash);
  assert.equal(chain.balanceOf("arbitrum", usdc.address, HOT), 0n, "a reorganised transfer gives its money back");
  assert.equal((await chain.transfersInTx("arbitrum", txHash))[0]!.canonical, false);
  await assert.rejects(() => chain.signer.forward({ idempotencyKey: "f", chain: "arbitrum", token: usdc.address, to: MERCHANT, merchantAmount: 5n, feeAmount: 0n }), /doesn't hold enough/);
  assert.deepEqual(await chain.transfersInTx("arbitrum", "0xunknown"), []);
});

test("sandbox stablecoins hold their dollar without live price feeds; other coins are still checked as live", async () => {
  const { sandboxTokens } = await import("../src/index.js");
  const calls: string[] = [];
  const t = sandboxTokens({ facts: async (_c, a) => (calls.push(a), null) });
  const f = await t.facts("arbitrum", usdc.address);
  assert.equal(f?.parityDeviationBps, 0);
  assert.equal(calls.length, 0, "no live feed asked for a stablecoin");
  assert.equal(await t.facts("arbitrum", "native"), null, "ETH goes to the live checks");
  assert.deepEqual(calls, ["native"]);
});

test("with each project's own company wallet, paid and overpaid still settle, sent from that wallet", async () => {
  for (const outcome of ["paid", "overpaid"] as const) {
    const w = await sandboxWorld({ vaults: true });
    const p = await w.project();
    const c = await w.checkout(p.apiKey);
    const s = await w.sim.simulate(p.apiKey, c.id, outcome);
    assert.equal(s.state, "settled", outcome);
    assert.deepEqual(w.events(), ["checkout.session.completed", "payout.settled"], outcome);
    assert.ok(s.forward?.plan?.from && s.forward.plan.from.toLowerCase() !== HOT.toLowerCase(), "sent from the project's own wallet");
    assert.ok(w.chain.balanceOf("arbitrum", usdc.address, MERCHANT) > 0n);
  }
});

test("a project added by a tool whose engine isn't marked as the sandbox still settles in the sandbox", async () => {
  // Before the fix, the owner's command-line tool registered projects without the sandbox flag, so a new
  // payout address got the 24-hour hold meant for real money and every test payment sat in forwarding.
  const w = await sandboxWorld({ vaults: true });
  const tool = new RecievrEngine(w.ports, { pepper: "p".repeat(40), checkoutBase: "https://pay.sandbox.test", routers: {}, hotWallets: { arbitrum: HOT } }, w.store);
  const p = await tool.registerMerchant({ name: "Northwind Audio", domain: "northwind.example", webhookUrl: "https://northwind.example/hooks", allowedOrigins: ["https://northwind.example"], settlement: { chain: "arbitrum", symbol: "USDC", address: MERCHANT } });
  const c = await w.checkout(p.apiKey);
  const s = await w.sim.simulate(p.apiKey, c.id, "paid");
  assert.equal(s.state, "settled");
  assert.ok(w.events().includes("payout.settled"));
});

test("simulated wrong network: the business is paid on the network the money arrived on, and the sandbox refuses what live can't do", async () => {
  const w = await sandboxWorld();
  const p = await w.project();
  const c = await w.checkout(p.apiKey);
  await assert.rejects(w.sim.simulate(p.apiKey, c.id, "wrong_network"), /second network/);
  await assert.rejects(w.engine.sandboxQuote(p.apiKey, c.id, { chain: "base", token: settlementAsset("base", "USDC").address, mode: "deposit" }), /doesn't take payments on this network/);
  await w.engine.setNetworkPayouts(p.merchant.id, ["base"], MERCHANT);
  const s = await w.sim.simulate(p.apiKey, c.id, "wrong_network");
  assert.equal(s.state, "settled");
  assert.equal(s.movedFrom, "arbitrum");
  assert.equal(w.chain.balanceOf("base", settlementAsset("base", "USDC").address, MERCHANT), 127_710_000n);
  assert.equal(w.chain.balanceOf("arbitrum", usdc.address, MERCHANT), 0n);
});

test("an overpayment can go back in full, and returning only the extra doesn't make the order look refunded", async () => {
  const w = await sandboxWorld();
  const p = await w.project();
  const c = await w.checkout(p.apiKey);
  await w.sim.simulate(p.apiKey, c.id, "overpaid");
  const s = (await w.engine.session(c.id))!;
  const paid = s.receivedCents as number;
  assert.ok(paid > s.amountCents);
  const m = s.merchantId;
  await assert.rejects(w.engine.startRefund(m, c.id, { amountCents: paid + 1 }), /not yet refunded/);
  const back = await w.engine.startRefund(m, c.id, { amountCents: paid - s.amountCents, to: SANDBOX_PAYER });
  await assert.rejects(w.engine.startRefund(m, c.id, { amountCents: s.amountCents + 1 }), /not yet refunded/);
  const st = (await w.store.getSession(c.id))!;
  st.value.refunds!.find((r) => r.id === back.id)!.status = "confirmed";
  await w.store.saveSession(st.value, st.version, []);
  const url = (await w.engine.proofLinkFor(m, c.id)).url;
  assert.equal((await w.engine.proof(url.split("/p/")[1] as string, "1.1.1.1")).state, "paid");
});
