/**
 * Pause drill (build plan M7): pull the emergency stop on money going out,
 * prove nothing leaves while it's on, that money coming in is still recorded,
 * that one owner can't lift it, that it survives a restart, and that two
 * owners lift it and the waiting payout then goes. Every step is timed.
 *
 *   DRILL_DATABASE_URL=postgres://.../empty_db pnpm --filter @recievr/api drill:pause
 *
 * Built from the production pieces, on a real Postgres: the stores, the
 * outflow switch, the signer wrapped exactly as main.ts wraps it (guarded by
 * the switch, watched by the alarms), the payout service, and the owner
 * dashboard's server with two owners signing in with passkeys over HTTP.
 * The chain is the sandbox's: it records every transfer a signer makes, so
 * "nothing left" is checked against what was actually sent.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { findVerified } from "@recievr/core";
import { AesGcmSealer, Outflows, PayoutService, RecievrEngine, SANDBOX_PAYER, SandboxChain, SqlControlStore, SqlPayoutStore, SqlStore, guardSigner, sandboxScreening, type EnginePorts } from "@recievr/engine";
import { buildAdminServer } from "../src/admin-server.js";
import { Alarms, observeSigner } from "../src/alarms.js";
import { addOwner, OwnerAuth, OwnerStore } from "../src/owner.js";
import { pgClient } from "../src/runtime.js";
import { SoftPasskey } from "../test/soft-passkey.js";

const url = process.env.DRILL_DATABASE_URL;
if (!url) throw new Error("set DRILL_DATABASE_URL to an empty Postgres database");
const ORIGIN = "https://desk.pay.example.com";
const RP = "desk.pay.example.com";
const HOT = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65";
const DEST = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const USDC = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";

const lines: string[] = [];
const started = performance.now();
const say = (s: string) => {
  const line = `${((performance.now() - started) / 1000).toFixed(2).padStart(6)} s  ${s}`;
  lines.push(line);
  console.log(line);
};

const db = pgClient(url);
const sealer = new AesGcmSealer([["k1", randomBytes(32)]]);
let t = Date.now();
const now = () => new Date(t);

// The owners' inbox: it outlives a server restart, as real email would.
const alerts: string[] = [];

async function build(chain = new SandboxChain({ arbitrum: HOT })) {
  const store = new SqlStore(db, sealer);
  const payoutStore = new SqlPayoutStore(db, sealer);
  const controls = new SqlControlStore(db, sealer);
  const owner = new OwnerStore(db, sealer);
  for (const s of [store, payoutStore, controls, owner]) await s.migrate();
  const alertOwners = (subject: string) => void alerts.push(subject);
  const alarms = new Alarms((subject) => alertOwners(subject));
  const outflows = new Outflows(controls, { now, alert: alertOwners });
  // Exactly as main.ts: every request to move money passes the switch, and refusals reach the alarms.
  const signer = observeSigner(guardSigner(chain.signer, outflows), alarms);
  let n = 0;
  const ports: EnginePorts = {
    clock: { now },
    random: { id: (p) => `${p}_${Date.now().toString(36)}${(++n).toString(36)}${randomBytes(4).toString("hex")}`, float: () => Math.random() },
    tokens: {
      async facts(c, address) {
        const token = findVerified(c, address);
        return token ? { token, verified: true, blocklisted: false, feeOnTransfer: false, rebasing: false, agreeingPriceSources: 2, liquidityCents: 1e12, parityDeviationBps: 0 } : null;
      },
    },
    routes: { route: async () => ({ amountIn: 0n, expectedOut: 0n, priceImpactBps: 0, crossChain: false, validUntil: new Date(t + 30_000), source: "pool" }) },
    screening: sandboxScreening(),
    deposits: { allocate: async () => ({ address: `0x${randomBytes(20).toString("hex")}`, derivationIndex: ++n }) },
    signer,
    resolver: { resolve: async () => ["93.184.215.14"] },
    webhooks: { post: async () => 200 },
  };
  const engine = new RecievrEngine(ports, { pepper: "drill-pepper-".repeat(4), checkoutBase: "https://checkout.example", routers: {}, hotWallets: { arbitrum: HOT }, sandbox: true, onEvent: (m, type, data) => alarms.event(m, type, data) }, store);
  const payouts = new PayoutService(engine, ports, store, payoutStore, { pepper: "drill-pepper-".repeat(4), hotWallets: { arbitrum: HOT }, onEvent: (m, type, data) => alarms.event(m, type, data) });
  const auth = new OwnerAuth(owner, { origin: ORIGIN, rpID: RP, rpName: "Recievr" }, { send: async () => {} }, () => t);
  const admin = buildAdminServer({ engine, payouts, auth, owner, outflows });
  await admin.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${(admin.server.address() as { port: number }).port}`;
  return { store, payoutStore, controls, owner, outflows, chain, engine, payouts, admin, base, alerts };
}

async function main() {
  let s = await build();
  type Opts = { flow: string; options: Record<string, unknown> };
  const post = async (path: string, body: unknown, cookie = "") => {
    const r = await fetch(`${s.base}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, "x-recievr-admin": "1", cookie }, body: JSON.stringify(body) });
    return { status: r.status, json: (await r.json().catch(() => ({}))) as Record<string, unknown>, cookie: (r.headers.get("set-cookie") ?? "").split(";")[0] as string };
  };
  const enroll = async (email: string) => {
    const creds = await addOwner(s.owner, email, now());
    const pk = new SoftPasskey(ORIGIN, RP);
    const o = await post("/admin/api/enroll/options", { token: creds.enrollToken });
    const { flow, options } = o.json as unknown as Opts;
    const f = await post("/admin/api/enroll/finish", { flow, response: pk.create(options), name: "Laptop" });
    assert.equal(f.status, 200);
    return { email, pk, cookie: f.cookie };
  };
  const proof = async (who: { cookie: string; pk: SoftPasskey }) => {
    const o = await post("/admin/api/step-up/options", {}, who.cookie);
    assert.equal(o.status, 200, JSON.stringify(o.json));
    const { flow, options } = o.json as unknown as Opts;
    return (await post("/admin/api/step-up/finish", { flow, response: who.pk.get(options) }, who.cookie)).json.proof as string;
  };
  const sentTo = () => s.chain.balanceOf("arbitrum", USDC, DEST);
  // A top-up is a real transfer on the sandbox chain, then moved on to the shared wallet the payouts leave from.
  const topUp = async (key: string, address: string, amount: bigint) => {
    const { txHash } = s.chain.record("arbitrum", [{ token: USDC, from: SANDBOX_PAYER, to: address, amount }]);
    s.chain.record("arbitrum", [{ token: USDC, from: address, to: HOT, amount }]);
    const r = await s.payouts.ingestTopUp("arbitrum", address, { txHash, logIndex: 0, token: USDC, amount, senders: [SANDBOX_PAYER], depth: 999, canonical: true, succeeded: true, seenAt: now() });
    assert.equal(r, "credited", key);
  };
  const available = async (apiKey: string) => (await s.payouts.balance(apiKey)).find((b) => b.symbol === "USDC")?.available ?? 0n;

  say("setting up: a project with a funded balance and a payout address, two owners with passkeys");
  const m = await s.engine.registerMerchant({ name: "Drill Shop", domain: "drill.example", webhookUrl: "https://drill.example/hooks", allowedOrigins: ["https://drill.example"], settlement: { chain: "arbitrum", symbol: "USDC", address: "0x90F79bf6EB2c4f870365E785982E1f101E93b906" } });
  const dest = await s.payouts.addDestination(m.apiKey, { chain: "arbitrum", symbol: "USDC", address: DEST });
  const top = await s.payouts.topUpAddress(m.apiKey, "arbitrum");
  await topUp("first top-up", top.address, 1_000_000_000n);
  t += 25 * 3600_000; // past the new address's 24-hour wait
  const ada = await enroll("ada@example.com");
  const grace = await enroll("grace@example.com");
  const payout = async (amount: string, ref: string) => s.payouts.createPayout(m.apiKey, { destination_id: dest.id, amount, reference: ref }, `drill-${ref}-${randomBytes(4).toString("hex")}`);

  const p1 = await payout("100", "before");
  await s.payouts.tick();
  assert.equal(sentTo(), 100_000_000n);
  say(`before the pause: a payout of 100 USDC went out (${(await s.payoutStore.getPayout(p1.id))?.value.status})`);

  const pullAt = performance.now();
  const paused = await post("/admin/api/outflows/pause", { reason: "drill: pretend a key may have leaked", proof: await proof(ada) }, ada.cookie);
  assert.equal(paused.status, 200);
  assert.equal(paused.json.paused, true);
  say(`Ada pulled the stop with one passkey touch: ${(performance.now() - pullAt).toFixed(0)} ms from asking to paused`);

  const p2 = await payout("250", "during");
  for (let i = 0; i < 3; i++) await s.payouts.tick();
  const waiting = (await s.payoutStore.getPayout(p2.id))?.value;
  assert.equal(waiting?.status, "queued");
  assert.equal(sentTo(), 100_000_000n, "nothing more reached the destination");
  say(`while paused: a new payout of 250 USDC stays "${waiting?.status}" ("${waiting?.failure}"); the chain shows nothing more sent`);

  const before = await available(m.apiKey);
  await topUp("top-up while paused", top.address, 500_000_000n);
  assert.equal(await available(m.apiKey), before + 500_000_000n);
  say("while paused: a 500 USDC payment coming in was still recorded and credited");

  for (let i = 0; i < 2; i++) {
    const r = await post("/admin/api/outflows/resume", { proof: await proof(ada) }, ada.cookie);
    assert.equal(r.json.paused, true);
  }
  say("Ada asked to lift it twice: still paused (it needs a second owner)");

  // A restart: every piece built again from the database; the switch is still on.
  await s.admin.close();
  s = await build(s.chain); // the chain is the outside world: it outlives the server
  for (let i = 0; i < 2; i++) await s.payouts.tick();
  assert.equal(sentTo(), 100_000_000n);
  assert.equal(await s.outflows.paused(), true);
  say("after a restart: still paused, and the waiting payout still hasn't gone");

  // The sessions lived in the old server's memory; both owners sign in again.
  const login = async (who: { email: string; pk: SoftPasskey; cookie: string }) => {
    const o = await post("/admin/api/login/options", { email: who.email });
    const { flow, options } = o.json as unknown as Opts;
    const f = await post("/admin/api/login/finish", { flow, response: who.pk.get(options) });
    assert.equal(f.status, 200);
    who.cookie = f.cookie;
  };
  await login(ada);
  await login(grace);
  await post("/admin/api/outflows/resume", { proof: await proof(ada) }, ada.cookie);
  const liftAt = performance.now();
  const lifted = await post("/admin/api/outflows/resume", { proof: await proof(grace) }, grace.cookie);
  assert.equal(lifted.json.paused, false);
  say(`Ada and Grace both lifted it with passkeys: ${(performance.now() - liftAt).toFixed(0)} ms for the second vote`);

  await s.payouts.tick();
  assert.equal(sentTo(), 350_000_000n);
  assert.equal((await s.payoutStore.getPayout(p2.id))?.value.status, "sent");
  say("after lifting: the waiting 250 USDC payout went out on the next run");
  for (const id of [p1.id, p2.id]) {
    const p = (await s.payoutStore.getPayout(id))?.value;
    for (const h of p?.hashes ?? []) for (const tr of await s.chain.transfersInTx("arbitrum", h)) await s.payouts.ingestPayoutTransfer(id, tr);
  }
  await s.payouts.tick();

  const problems = await s.payoutStore.verifyLedger();
  assert.deepEqual(problems, []);
  const head = await s.payoutStore.ledgerHead();
  say(`the ledger checks out end to end (${head.n} rows); balance left ${Number(await available(m.apiKey)) / 1e6} USDC = 1000 + 500 in, 350 out`);
  assert.equal(await available(m.apiKey), 1_150_000_000n);
  const log = (await (await fetch(`${s.base}/admin/api/activity`, { headers: { cookie: ada.cookie } })).json()) as { action: string; by?: string }[];
  say(`owner alerts sent: ${s.alerts.join(" | ")}; activity log: ${log.filter((e) => /money going out/.test(e.action)).map((e) => `${e.action} (${e.by ?? "?"})`).join(", ")}`);
  assert.ok(s.alerts.some((a) => /paused all money going out/.test(a)), "owners were told of the pause");
  assert.ok(s.alerts.includes("Recievr resumed money going out"));
  await s.admin.close();
  await db.end();
  console.log("\nPAUSE DRILL PASSED");
}

main().catch(async (e) => {
  console.error(e);
  await db.end().catch(() => {});
  process.exit(1);
});
