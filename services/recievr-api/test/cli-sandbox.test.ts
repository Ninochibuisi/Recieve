/**
 * The owner's command-line tool on a test-mode server set up the way production runs it
 * (NODE_ENV=production, RECIEVR_SANDBOX=1, a shared wallet and each project's own company wallet).
 * A project added from the command line must settle its simulated payments, with the payout.settled
 * webhook, exactly like one added over HTTP; and the tool must work with or without company-wallet keys.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { HDKey } from "@scure/bip32";
import { XpubAddresses } from "@recievr/chain";
import { RecievrEngine, SandboxChain, SandboxSimulator, sandboxScreening, sandboxTokens, type EnginePorts } from "@recievr/engine";
import { engineSettings, loadConfig } from "../src/config.js";
import { openRuntime } from "../src/runtime.js";

const run = promisify(execFile);
const CLI = new URL("../src/cli.ts", import.meta.url).pathname;
const root = HDKey.fromMasterSeed(new Uint8Array(32).fill(9));
const HOT = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65";
const PAYOUT = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";

async function sandboxEnv(opts: { vaults: boolean; live?: boolean }) {
  const dir = await mkdtemp(join(tmpdir(), "recievr-cli-"));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    NODE_ENV: "production",
    RECIEVR_DATA_DIR: dir,
    RECIEVR_CHECKOUT_ORIGIN: "https://pay.recievr.com",
    RECIEVR_DASHBOARD_ORIGIN: "https://desk-test.recievr.com",
    RECIEVR_DATA_KEY: `k1:${Buffer.alloc(32, 3).toString("base64")}`,
    RECIEVR_PEPPER: "cli-sandbox-pepper-".repeat(3),
    RECIEVR_XPUB_ARBITRUM: root.derive("m/44'/60'/0'/1").publicExtendedKey,
    // In production mode a shared wallet needs company-wallet keys too, so "no company-wallet keys" means neither.
    ...(opts.vaults ? { RECIEVR_HOT_ARBITRUM: HOT, RECIEVR_VAULT_XPUB_ARBITRUM: root.derive("m/44'/60'/0'/2").publicExtendedKey } : {}),
    ...(opts.live ? {} : { RECIEVR_SANDBOX: "1", RECIEVR_SANDBOX_CONFIRM: "no-real-money" }),
  };
  return { dir, env, done: () => rm(dir, { recursive: true, force: true }) };
}

const addProject = (env: NodeJS.ProcessEnv, extra: string[] = []) =>
  run(process.execPath, ["--import", "tsx", CLI, "projects", "add", "--name", "Northwind Audio", "--domain", "northwind.example", "--webhook", "https://northwind.example/hooks", "--origin", "https://northwind.example", "--settle", `arbitrum:USDC:${PAYOUT}`, ...extra], { env, cwd: new URL("..", import.meta.url).pathname });

/** The engine the test-mode server builds from the same settings (see src/main.ts), with a simulated chain. */
async function serverEngine(env: NodeJS.ProcessEnv) {
  const cfg = loadConfig(env);
  const rt = await openRuntime(cfg);
  const chain = new SandboxChain(cfg.hotWallets);
  const sent: string[] = [];
  const ports: EnginePorts = {
    clock: { now: () => new Date() },
    random: { id: (p) => `${p}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`, float: () => Math.random() },
    tokens: sandboxTokens({ facts: async () => null }),
    routes: { route: async (_f, _t, amountIn) => ({ amountIn, expectedOut: amountIn, priceImpactBps: 1, crossChain: false, validUntil: new Date(Date.now() + 600_000) }) },
    screening: sandboxScreening(),
    deposits: new XpubAddresses(cfg.xpubs, (c) => rt.counter.next(c)),
    signer: chain.signer,
    resolver: { resolve: async () => ["93.184.215.14"] },
    webhooks: { post: async (_url, _ip, _h, body) => (sent.push(JSON.parse(body).type as string), 200) },
    payTo: rt.payTo,
    checkXpub: rt.checkXpub,
    ...(rt.vaults ? { vaults: rt.vaults } : {}),
  };
  const engine = new RecievrEngine(ports, engineSettings(cfg), rt.store);
  return { cfg, engine, sim: new SandboxSimulator(engine, chain), sent, close: () => rt.db.end() };
}

const keyOf = (out: string) => out.match(/rcsk_test_[A-Za-z0-9_-]+/)?.[0] ?? "";

test("production-mode test server: a project added from the command line settles paid and overpaid, with payout.settled", { timeout: 120_000 }, async () => {
  const box = await sandboxEnv({ vaults: true });
  try {
    const { stdout } = await addProject(box.env);
    const key = keyOf(stdout);
    assert.ok(key, stdout);
    const w = await serverEngine(box.env);
    assert.equal(w.cfg.production, true);
    assert.equal(w.cfg.sandbox, true);
    for (const outcome of ["paid", "overpaid"] as const) {
      w.sent.length = 0;
      const c = await w.engine.createSession(key, { amount_cents: 2500, reference: `o-${outcome}` }, `idem-${outcome}-cli-sandbox`);
      const s = await w.sim.simulate(key, c.id, outcome);
      assert.equal(s.state, "settled", `${outcome}: ${JSON.stringify(s.notes)}`);
      assert.deepEqual(w.sent, ["checkout.session.completed", "payout.settled"], outcome);
      assert.notEqual(s.forward?.plan?.from?.toLowerCase(), HOT.toLowerCase(), "sent from the project's own company wallet");
    }
    await w.close();
  } finally {
    await box.done();
  }
});

test("projects add works without company-wallet keys", { timeout: 120_000 }, async () => {
  const box = await sandboxEnv({ vaults: false });
  try {
    const { stdout } = await addProject(box.env);
    assert.ok(keyOf(stdout), stdout);
    const w = await serverEngine(box.env);
    const c = await w.engine.createSession(keyOf(stdout), { amount_cents: 2500, reference: "no-vault" }, "idem-no-vault-cli-sandbox");
    assert.equal((await w.sim.simulate(keyOf(stdout), c.id, "paid")).state, "settled");
    await w.close();
  } finally {
    await box.done();
  }
});

test("on a live server, projects add takes one payout address only when asked with --single-address", { timeout: 120_000 }, async () => {
  const box = await sandboxEnv({ vaults: true, live: true });
  // The owner tool reads the live server's own settings, which must be complete.
  Object.assign(box.env, { RECIEVR_SIGNER_URL: "https://signer.invalid", RECIEVR_SIGNER_KEY: "k".repeat(40), RECIEVR_BLOCKLIST_FILE: join(box.dir, "blocklist.txt") });
  // Placeholders: this command never calls the signer, it only needs a complete live configuration.
  for (const [k, f] of [["RECIEVR_SIGNER_CLIENT_CERT", "client.crt"], ["RECIEVR_SIGNER_CLIENT_KEY", "client.key"], ["RECIEVR_SIGNER_CA", "signer-ca.crt"]] as const) {
    writeFileSync(join(box.dir, f), "placeholder");
    box.env[k] = join(box.dir, f);
  }
  try {
    await assert.rejects(addProject(box.env), (e: { stderr?: string }) => /extended public key|single payout address/.test(e.stderr ?? ""));
    const { stdout } = await addProject(box.env, ["--single-address"]);
    assert.match(stdout, /rcsk_live_/);
    assert.match(stdout, new RegExp(`to ${PAYOUT}`));
  } finally {
    await box.done();
  }
});
