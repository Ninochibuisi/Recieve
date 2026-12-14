/**
 * Production rehearsal. Everything real except the chain is a local copy of
 * Arbitrum (real USDC, USDT, ETH, ARB and Uniswap pools, copied from the live
 * chain) and the signer is a stand-in that enforces the documented checks.
 *
 *   - the real Recievr API process (services/recievr-api/src/main.ts), its
 *     background loop, chain watchers, local encrypted database and restarts
 *   - the real tunnel contracts, deployed on the copy
 *   - customers paying from wallets and by address, a merchant receiving
 *     signed webhooks, verified with the server SDK
 *
 * Run: pnpm --filter @recievr/rehearsal rehearse
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { createWriteStream, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { HDKey } from "@scure/bip32";
import { mnemonicToSeedSync } from "@scure/bip39";
import { forwarderAddress } from "@recievr/chain";
import { verifyWebhook } from "@recievr/node";
import { decodeFunctionData, encodeDeployData, encodeFunctionData, getAddress, type Abi, type Hex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { ERC20, Fork } from "./fork.js";
import { startSigner } from "./signer.js";
import { startUpstream } from "./upstream.js";

const HERE = new URL("..", import.meta.url).pathname;
const ROOT = new URL("../../../", import.meta.url).pathname;
const WORK = process.env.REHEARSAL_DIR ?? `${HERE}.rehearsal`;
const art = JSON.parse(readFileSync(`${ROOT}packages/recievr-contracts/src/artifacts.json`, "utf8")) as Record<string, { abi: Abi; bytecode: Hex }>;
const Router = art.RecievrRouter!;
const Factory = art.RecievrForwarderFactory!;

const T = {
  USDC: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
  USDT: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9",
  ARB: "0x912CE59144191C1204E64559FE8253a0e49E6548",
  WETH: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
};
const SWAP_ROUTER_02 = "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45";
const DEV_MNEMONIC = "test test test test test test test test test test test junk";

// Hardhat's unlocked accounts come from the same public test words (m/44'/60'/0'/0/i).
const ACC = (i: number) => mnemonicToAccount(DEV_MNEMONIC, { addressIndex: i }).address as string;

const DEPLOYER = ACC(0);
const RELAYER = ACC(1);
const CUSTOMERS = [5, 6, 7, 8, 9].map(ACC);
const TREASURY = "0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf";
const MERCHANT = getAddress(`0x${randomBytes(20).toString("hex")}`);

/* ---------- results ---------- */

type Result = { name: string; ok: boolean; detail: string };
const results: Result[] = [];
const notes: string[] = [];
async function scenario(name: string, fn: () => Promise<string | void>) {
  const t0 = Date.now();
  try {
    const d = (await fn()) ?? "";
    results.push({ name, ok: true, detail: d });
    console.log(`ok    ${name} (${((Date.now() - t0) / 1000).toFixed(0)}s)${d ? `\n      ${d}` : ""}`);
  } catch (err) {
    results.push({ name, ok: false, detail: (err as Error).message });
    console.log(`FAIL  ${name}\n      ${(err as Error).message.split("\n").slice(0, 6).join("\n      ")}`);
    for (const l of signerLog().slice(-3)) console.log(`      signer: ${l.path} ${String(l.body.idempotencyKey ?? "")} ${l.outcome.slice(0, 300)}`);
  }
}
function expect(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
let signerLog: () => { path: string; body: Record<string, unknown>; outcome: string }[] = () => [];
const fmt = (n: bigint, d = 6) => (Number(n) / 10 ** d).toFixed(d > 8 ? 6 : d);

/* ---------- the pieces ---------- */

const PORTS = { fork: 8645, api: 8790, signer: 8791, sink: 8792, upstream: 8793 };
const API = `http://127.0.0.1:${PORTS.api}`;
const ADMIN = randomBytes(24).toString("base64url");
const SIGNER_KEY = randomBytes(32).toString("hex");

rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", `${WORK}/key.pem`, "-out", `${WORK}/cert.pem`, "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });

const hooks: { raw: string; sig: string; type: string; data: Record<string, unknown> }[] = [];
const sink = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const j = JSON.parse(raw) as { type: string; data: Record<string, unknown> };
    hooks.push({ raw, sig: String(req.headers["recievr-signature"] ?? ""), type: j.type, data: j.data });
    res.writeHead(200).end("ok");
  });
}).listen(PORTS.sink, "127.0.0.1");

console.log("starting the local copy of Arbitrum...");
mkdirSync(`${HERE}cache`, { recursive: true });
const upstream = startUpstream({ port: PORTS.upstream, urls: (process.env.FORK_URLS ?? "https://arb1.arbitrum.io/rpc").split(","), cacheFile: `${HERE}cache/upstream.json`, logFile: `${WORK}/upstream.log` });
const fork = await Fork.start(PORTS.fork, HERE, `${WORK}/chain.log`, upstream.url);
const block = await fork.client.getBlockNumber();
console.log(`copied Arbitrum at block ${block}`);

const router = await fork.deploy(DEPLOYER, encodeDeployData({ abi: Router.abi, bytecode: Router.bytecode, args: [TREASURY, SWAP_ROUTER_02, T.WETH] }));
// Arbitrum's real Chainlink feeds (the ones the server's price checks use) and its sequencer-uptime feed.
const FEEDS = [
  { token: T.USDC, feed: "0x50834F3163758fcC1Df9973b6e91f0F0F0434aD3", maxAge: 86_400 + 1_800, maxBelowBps: 50 },
  { token: T.USDT, feed: "0x3f3f5dF88dC9F13eac63DF89EC16ef6e7E25DdE7", maxAge: 86_400 + 1_800, maxBelowBps: 50 },
  { token: T.ARB, feed: "0xb2A824043730FE05F3DA2efaFa1CBbe83fa548D6", maxAge: 86_400 + 1_800, maxBelowBps: 150 },
  { token: T.WETH, feed: "0x639Fe6ab55C921f74e7fac1ee960C0B6293ba612", maxAge: 86_400 + 1_800, maxBelowBps: 100 },
];
const SEQUENCER_FEED = "0xFdB631F5EE196F0ed6FAa767959853A9F217697D";
const factory = await fork.deploy(DEPLOYER, encodeDeployData({ abi: Factory.abi, bytecode: Factory.bytecode, args: [TREASURY, SWAP_ROUTER_02, RELAYER, SEQUENCER_FEED, FEEDS] }));
console.log(`router ${router}\nfactory ${factory}\nmerchant ${MERCHANT}`);
const signer = startSigner({ port: PORTS.signer, key: SIGNER_KEY, cert: `${WORK}/cert.pem`, keyFile: `${WORK}/key.pem`, fork, factory, relayer: RELAYER });
signerLog = () => signer.log;

const root = HDKey.fromMasterSeed(mnemonicToSeedSync(DEV_MNEMONIC));
const DATA_KEY = `k1:${randomBytes(32).toString("base64")}`;
let api: ChildProcess | null = null;
let apiRun = 0;
async function startApi(clockOffsetMs: number) {
  const out = createWriteStream(`${WORK}/api-${++apiRun}.log`);
  api = spawn("npx", ["tsx", "src/main.ts"], {
    cwd: `${ROOT}services/recievr-api`,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: apiEnv(clockOffsetMs),
  });
  api.stdout?.pipe(out);
  api.stderr?.pipe(out);
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`${API}/v1/checkout`);
      if (r.status < 500) return;
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`the API did not start; see ${WORK}/api-${apiRun}.log`);
}
function apiEnv(clockOffsetMs: number): NodeJS.ProcessEnv {
  return {
      ...process.env,
      NODE_ENV: "development",
      NODE_USE_ENV_PROXY: "1",
      NO_PROXY: "127.0.0.1,localhost",
      no_proxy: "127.0.0.1,localhost",
      NODE_EXTRA_CA_CERTS: `${WORK}/cert.pem`,
      PORT: String(PORTS.api),
      RECIEVR_ADMIN_PORT: String(PORTS.api + 10),
      RECIEVR_DATA_DIR: `${WORK}/db`,
      RECIEVR_DATA_KEY: DATA_KEY,
      RECIEVR_ALLOW_ONBOARDING: "1",
      RECIEVR_ADMIN_TOKEN: ADMIN,
      RECIEVR_RPC_ARBITRUM: fork.url,
      RECIEVR_XPUB_ARBITRUM: root.derive("m/44'/60'/0'/1").publicExtendedKey,
      RECIEVR_VAULT_XPUB_ARBITRUM: root.derive("m/44'/60'/0'/2").publicExtendedKey,
      RECIEVR_HOT_ARBITRUM: ACC(4),
      RECIEVR_ROUTER_ARBITRUM: router,
      RECIEVR_TUNNEL_FACTORY_ARBITRUM: factory,
      RECIEVR_SIGNER_URL: `https://127.0.0.1:${PORTS.signer}`,
      RECIEVR_SIGNER_KEY: SIGNER_KEY,
      RECIEVR_DEV_WEBHOOK_SINK: `http://127.0.0.1:${PORTS.sink}/hooks`,
      RECIEVR_DEV_CLOCK_OFFSET_MS: String(clockOffsetMs),
      RECIEVR_FORWARD_DELAY_SECONDS: "0,0",
  };
}
async function stopApi() {
  if (!api?.pid) return;
  const p = api;
  try {
    process.kill(-p.pid!, "SIGTERM");
  } catch {
    /* gone */
  }
  await new Promise((r) => setTimeout(r, 2500));
  api = null;
}

/* ---------- talking to the API like a merchant and a customer ---------- */

async function call<T = Record<string, unknown>>(method: string, path: string, opts: { key?: string; token?: string; body?: unknown; idem?: string; admin?: boolean } = {}): Promise<{ status: number; json: T }> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  if (opts.key) headers.authorization = `Bearer ${opts.key}`;
  if (opts.token) headers["x-checkout-token"] = opts.token;
  if (opts.idem) headers["idempotency-key"] = opts.idem;
  if (opts.admin) headers["x-admin-token"] = ADMIN;
  const r = await fetch(`${API}${path}`, { method, headers, ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}) });
  return { status: r.status, json: (await r.json().catch(() => ({}))) as T };
}

let merchant = { id: "", api_key: "", webhook_secret: "" };
type Checkout = { id: string; token: string };
async function checkout(cents: number, reference: string): Promise<Checkout> {
  const r = await call<{ id: string; client_token: string }>("POST", "/v1/sessions", { key: merchant.api_key, idem: `idem-${randomBytes(8).toString("hex")}`, body: { amount_cents: cents, reference } });
  expect(r.status === 201, `session: ${r.status} ${JSON.stringify(r.json)}`);
  return { id: r.json.id, token: r.json.client_token };
}
type Quote = { payAmount: string; depositAddress?: string; expiresAt: number; option: { symbol: string } };
async function quote(c: Checkout, token: string, mode: "wallet" | "deposit"): Promise<Quote> {
  const r = await call<Quote>("POST", "/v1/checkout/quote", { token: c.token, body: { option_id: `arbitrum:${token}`, mode } });
  expect(r.status === 200, `quote ${mode} ${token}: ${r.status} ${JSON.stringify(r.json)}`);
  return r.json;
}
async function state(c: Checkout) {
  return (await call<{ state: string; payment: Record<string, unknown> | null }>("GET", `/v1/sessions/${c.id}`, { key: merchant.api_key })).json;
}
/** Mines blocks so payments become final, and waits for the server to move the checkout to one of `want`. */
async function settle(c: Checkout, want: string[], timeoutS = 150): Promise<string> {
  const t0 = Date.now();
  let last = "";
  while (Date.now() - t0 < timeoutS * 1000) {
    await fork.mine(120);
    last = (await state(c)).state;
    if (want.includes(last)) return last;
    await new Promise((r) => setTimeout(r, 2500));
  }
  throw new Error(`still "${last}" after ${timeoutS}s, wanted ${want.join(" or ")}`);
}
async function payFromWallet(c: Checkout, customer: string) {
  const r = await call<{ chainId: number; approvals: { token: string; data: string; amount: string }[]; to: string; data: string; value: string }>("POST", "/v1/checkout/pay-tx", { token: c.token, body: {} });
  expect(r.status === 200, `pay-tx: ${r.status} ${JSON.stringify(r.json)}`);
  expect(r.json.chainId === 42161, "wrong chain id");
  for (const a of r.json.approvals) expect((await fork.send(customer, a.token, a.data)).ok, "approval failed");
  const sent = await fork.send(customer, r.json.to, r.json.data, BigInt(r.json.value));
  return { ...sent, tx: r.json };
}
const transfer = (token: string, to: string, amount: bigint) => encodeFunctionData({ abi: ERC20, functionName: "transfer", args: [to as Hex, amount] });

/* ---------- run ---------- */

try {
  await startApi(0);
  const reg = await call<typeof merchant>("POST", "/v1/merchants", {
    admin: true,
    body: { name: "Rehearsal Shop", domain: "shop.rehearsal.example", webhook_url: "https://shop.rehearsal.example/hooks", allowed_origins: ["https://shop.rehearsal.example"], settlement: { chain: "arbitrum", symbol: "USDC", address: MERCHANT } },
  });
  expect(reg.status === 201, `merchant: ${reg.status} ${JSON.stringify(reg.json)}`);
  merchant = reg.json;
  for (const c of CUSTOMERS) {
    await fork.deal(T.USDC, c, 10_000n * 10n ** 6n);
    await fork.deal(T.USDT, c, 10_000n * 10n ** 6n);
    await fork.deal(T.ARB, c, 10_000n * 10n ** 18n);
    await fork.setEth(c, 10n * 10n ** 18n);
  }

  console.log("\n--- day one: the merchant's address is still in its 24-hour wait ---");
  await scenario("a brand-new payout address is never baked into a forwarder", async () => {
    const c = await checkout(5_000, "Order A1");
    const q = await quote(c, T.USDC, "deposit");
    const relays = signer.log.length;
    await fork.send(CUSTOMERS[0]!, T.USDC, transfer(T.USDC, q.depositAddress!, BigInt(q.payAmount)));
    const s = await settle(c, ["paid", "converting", "forwarding", "held", "failed", "settled"]);
    const asked = signer.log.slice(relays).map((l) => `${l.path} ${l.outcome}`);
    expect(!asked.some((a) => a.startsWith("/v1/relay")), `used the tunnel anyway: ${asked}`);
    return `state ${s}; signer was asked: ${asked.join("; ") || "nothing yet"}`;
  });
  await scenario("wallet payment while the payout address is in its 24-hour wait is refused", async () => {
    const c = await checkout(2_500, "Order A2");
    const r = await call<{ error?: { message?: string } }>("POST", "/v1/checkout/quote", { token: c.token, body: { option_id: `arbitrum:${T.USDC}`, mode: "wallet" } });
    expect(r.status !== 200, `wallet quote allowed during the wait: ${r.status}`);
    const before = await fork.balance(T.USDC, MERCHANT);
    expect(before === 0n, "money already reached the new address");
    return `refused (${r.status}): ${r.json.error?.message ?? ""}`;
  });

  console.log("\n--- 25 hours later (server restarted with its clock moved; chain moved too) ---");
  // Only the server's clock moves: the chain keeps real time, so its price feeds stay fresh.
  await stopApi();
  await startApi(25 * 3600_000);
  // The first exchange quote on a fresh copy downloads the pools' data and can outlast the server's price
  // timeout. Ask until each coin prices once; later quotes answer from the local copy.
  for (const [token, label] of [["native", "ETH"], [T.USDT, "USDT"]] as const) {
    const t0 = Date.now();
    while (Date.now() - t0 < 600_000) {
      // A new checkout each time: quotes are limited per checkout.
      const c = await checkout(1_000, `warm ${label}`);
      const r = await call("POST", "/v1/checkout/quote", { token: c.token, body: { option_id: `arbitrum:${token}`, mode: "wallet" } });
      if (r.status === 200) break;
      await new Promise((ok) => setTimeout(ok, 5_000));
    }
    console.log(`price for ${label} ready after ${Math.round((Date.now() - t0) / 1000)}s`);
  }

  await scenario("server restart: records survive, encrypted, and the loop resumes", async () => {
    const r = await call<{ state: string }>("GET", `/v1/sessions/${(await checkout(100, "probe")).id}`, { key: merchant.api_key });
    expect(r.status === 200, "merchant key no longer works after restart");
    let plain = false;
    try {
      execFileSync("grep", ["-rqa", "shop.rehearsal.example/hooks", `${WORK}/db`]);
      plain = true;
    } catch {
      /* not found */
    }
    expect(!plain, "the merchant's webhook address is readable in the database files");
    return "merchant key still works; webhook address not readable in the database files";
  });

  await scenario("wallet: pays in USDC, merchant paid directly, 0.5% fee, signed webhook", async () => {
    const c = await checkout(12_900, "Order B1");
    const q = await quote(c, T.USDC, "wallet");
    const [m0, t0] = [await fork.balance(T.USDC, MERCHANT), await fork.balance(T.USDC, TREASURY)];
    const p = await payFromWallet(c, CUSTOMERS[1]!);
    expect(p.ok, "the payment reverted");
    const [m, t] = [(await fork.balance(T.USDC, MERCHANT)) - m0, (await fork.balance(T.USDC, TREASURY)) - t0];
    expect(m + t === BigInt(q.payAmount), `paid ${q.payAmount}, split ${m}+${t}`);
    expect(t * 1000n / (m + t) === 5n, `fee is not 0.5%: ${t}`);
    const s = await settle(c, ["settled", "paid"]);
    return `customer paid ${fmt(BigInt(q.payAmount))} USDC; merchant got ${fmt(m)}, fee ${fmt(t)}; checkout ${s}`;
  });

  await scenario("wallet: pays in ETH, converted on the real exchange in the same transaction", async () => {
    const c = await checkout(4_000, "Order B2");
    const q = await quote(c, "native", "wallet");
    const m0 = await fork.balance(T.USDC, MERCHANT);
    const e0 = await fork.balance("native", CUSTOMERS[2]!);
    const p = await payFromWallet(c, CUSTOMERS[2]!);
    expect(p.ok, "the payment reverted");
    const m = (await fork.balance(T.USDC, MERCHANT)) - m0;
    expect(m >= (4_000n * 10n ** 4n * 995n) / 1000n, `merchant got only ${fmt(m)} USDC for a $40 order`);
    const s = await settle(c, ["settled", "paid"]);
    return `customer spent ${fmt(e0 - (await fork.balance("native", CUSTOMERS[2]!)), 18)} ETH (quote ${fmt(BigInt(q.payAmount), 18)}); merchant got ${fmt(m)} USDC; checkout ${s}`;
  });

  await scenario("wallet: pays in USDT, converted to USDC in the same transaction", async () => {
    const c = await checkout(7_500, "Order B3");
    await quote(c, T.USDT, "wallet");
    const m0 = await fork.balance(T.USDC, MERCHANT);
    const p = await payFromWallet(c, CUSTOMERS[3]!);
    expect(p.ok, "the payment reverted");
    const m = (await fork.balance(T.USDC, MERCHANT)) - m0;
    expect(m >= (7_500n * 10n ** 4n * 995n) / 1000n, `merchant got only ${fmt(m)}`);
    return `merchant got ${fmt(m)} USDC for a $75.00 order; checkout ${await settle(c, ["settled", "paid"])}`;
  });

  await scenario("wallet: a second click can't charge twice", async () => {
    const c = await checkout(1_000, "Order B4");
    await quote(c, T.USDC, "wallet");
    const p = await payFromWallet(c, CUSTOMERS[4]!);
    expect(p.ok, "first payment failed");
    for (const a of p.tx.approvals) await fork.send(CUSTOMERS[4]!, a.token, a.data);
    const again = await fork.attempt(CUSTOMERS[4]!, p.tx.to, p.tx.data);
    expect(!again.ok && /already paid/.test(again.reason), `second payment: ${JSON.stringify(again)}`);
    return "second identical payment refused by the contract";
  });

  await scenario("address: USDC to the one-time forwarder, pushed straight to the merchant", async () => {
    const c = await checkout(12_900, "Order C1");
    const q = await quote(c, T.USDC, "deposit");
    const [m0, t0] = [await fork.balance(T.USDC, MERCHANT), await fork.balance(T.USDC, TREASURY)];
    await fork.send(CUSTOMERS[1]!, T.USDC, transfer(T.USDC, q.depositAddress!, BigInt(q.payAmount)));
    const s = await settle(c, ["settled"]);
    const [m, t] = [(await fork.balance(T.USDC, MERCHANT)) - m0, (await fork.balance(T.USDC, TREASURY)) - t0];
    expect(m + t === BigInt(q.payAmount), `paid ${q.payAmount}, split ${m}+${t}`);
    expect((await fork.balance(T.USDC, q.depositAddress!)) === 0n, "money left on the forwarder");
    const hook = hooks.find((h) => h.type === "payout.settled" && h.data.session_id === c.id);
    expect(hook?.data.direct === true, "no direct payout.settled webhook");
    return `merchant got ${fmt(m)}, fee ${fmt(t)}; ${s}; webhook direct=true`;
  });

  await scenario("address: USDT to the forwarder, converted on the way, at least the agreed amount", async () => {
    const c = await checkout(5_000, "Order C2");
    const q = await quote(c, T.USDT, "deposit");
    const m0 = await fork.balance(T.USDC, MERCHANT);
    await fork.send(CUSTOMERS[2]!, T.USDT, transfer(T.USDT, q.depositAddress!, BigInt(q.payAmount)));
    const s = await settle(c, ["settled"]);
    const m = (await fork.balance(T.USDC, MERCHANT)) - m0;
    expect(m >= (5_000n * 10n ** 4n * 995n) / 1000n * 99n / 100n, `merchant got only ${fmt(m)}`);
    return `paid ${fmt(BigInt(q.payAmount))} USDT; merchant got ${fmt(m)} USDC; ${s}`;
  });

  await scenario("address: paid short, then topped up, completes once", async () => {
    const c = await checkout(6_000, "Order C3");
    const q = await quote(c, T.USDC, "deposit");
    const due = BigInt(q.payAmount);
    await fork.send(CUSTOMERS[3]!, T.USDC, transfer(T.USDC, q.depositAddress!, due / 2n));
    // Short is not final while the checkout is open: it waits for the rest ("underpaid" only once the window closes).
    const first = await settle(c, ["confirming", "underpaid"], 90);
    await fork.send(CUSTOMERS[3]!, T.USDC, transfer(T.USDC, q.depositAddress!, due - due / 2n));
    const s = await settle(c, ["settled"]);
    const settled = hooks.filter((h) => h.type === "payout.settled" && h.data.session_id === c.id);
    expect(settled.length === 1, `${settled.length} payout.settled webhooks`);
    return `${first} -> ${s}`;
  });

  await scenario("address: paid too much, the merchant gets all of it less the fee", async () => {
    const c = await checkout(3_000, "Order C4");
    const q = await quote(c, T.USDC, "deposit");
    const extra = 5n * 10n ** 6n;
    const m0 = await fork.balance(T.USDC, MERCHANT);
    await fork.send(CUSTOMERS[3]!, T.USDC, transfer(T.USDC, q.depositAddress!, BigInt(q.payAmount) + extra));
    const s = await settle(c, ["settled"]);
    const m = (await fork.balance(T.USDC, MERCHANT)) - m0;
    expect(m === ((BigInt(q.payAmount) + extra) * 995n) / 1000n, `merchant got ${fmt(m)}`);
    return `paid ${fmt(BigInt(q.payAmount) + extra)}; merchant got ${fmt(m)}; ${s}`;
  });

  await scenario("address: paid after the checkout expired still completes", async () => {
    const c = await checkout(2_000, "Order C5");
    const q = await quote(c, T.USDC, "deposit");
    await stopApi();
    await startApi(25 * 3600_000 + 3 * 3600_000);
    await fork.send(CUSTOMERS[4]!, T.USDC, transfer(T.USDC, q.depositAddress!, BigInt(q.payAmount)));
    const s = await settle(c, ["settled", "expired"]);
    expect(s === "settled", `ended ${s}`);
    return s;
  });

  await scenario("restart mid-payment: the push still happens once", async () => {
    const c = await checkout(1_500, "Order C6");
    const q = await quote(c, T.USDC, "deposit");
    await fork.send(CUSTOMERS[4]!, T.USDC, transfer(T.USDC, q.depositAddress!, BigInt(q.payAmount)));
    await fork.mine(600);
    await stopApi();
    await startApi(25 * 3600_000 + 3 * 3600_000);
    const s = await settle(c, ["settled"]);
    const pushes = signer.log.filter((l) => l.path === "/v1/relay" && String(l.body.idempotencyKey).includes(c.id) && l.outcome.endsWith("sent"));
    expect(pushes.length === 1, `${pushes.length} pushes`);
    return `${s}; one push`;
  });

  await scenario("wrong coin sent to a forwarder: the merchant can take it back", async () => {
    const c = await checkout(2_000, "Order C7");
    const q = await quote(c, T.USDC, "deposit");
    await fork.send(CUSTOMERS[0]!, T.ARB, transfer(T.ARB, q.depositAddress!, 50n * 10n ** 18n));
    const view = await state(c);
    const fw = (view as Record<string, unknown>).forwarder as { ref?: string; payout_address?: string; token?: string; factory?: string } | null;
    expect(fw?.ref, "the merchant isn't told the checkout reference a rescue needs");
    expect(fw.factory?.toLowerCase() === factory.toLowerCase(), "session view names the wrong factory");
    const intent = { ref: fw.ref as Hex, merchant: fw.payout_address as Hex, token: fw.token as Hex };
    expect(forwarderAddress(factory, intent).toLowerCase() === q.depositAddress!.toLowerCase(), "reference doesn't match the address");
    await fork.act(MERCHANT);
    const r = await fork.send(MERCHANT, factory, encodeFunctionData({ abi: Factory.abi, functionName: "rescue", args: [intent, T.ARB] }));
    expect(r.ok, "rescue reverted");
    return `merchant took back ${fmt(await fork.balance(T.ARB, MERCHANT), 18)} ARB (less the fee)`;
  });

  console.log("\n--- attacks ---");

  await scenario("attack: a stranger pays the checkout's reference to themselves through the real contract", async () => {
    const c = await checkout(3_300, "Order X1");
    await quote(c, T.USDC, "wallet");
    const tx = await call<{ to: string; data: string; approvals: { token: string; data: string }[] }>("POST", "/v1/checkout/pay-tx", { token: c.token, body: {} });
    expect(tx.status === 200, `pay-tx ${tx.status}`);
    // Same checkout reference, but the attacker as merchant and a token amount of 1.
    const real = decodeFunctionData({ abi: Router.abi, data: tx.json.data as Hex });
    const p = (real.args as unknown[])[0] as { ref: Hex; merchant: Hex; token: Hex; amount: bigint; deadline: bigint };
    const forged = { ...p, merchant: CUSTOMERS[0] as Hex, amount: 1n };
    await fork.send(CUSTOMERS[0]!, T.USDC, encodeFunctionData({ abi: ERC20, functionName: "approve", args: [router as Hex, 10n] }));
    const r = await fork.send(CUSTOMERS[0]!, router, encodeFunctionData({ abi: Router.abi, functionName: "pay", args: [forged] }));
    expect(r.ok, "forged payment reverted (it should go through, and be ignored)");
    await fork.mine(240);
    await new Promise((ok) => setTimeout(ok, 8_000));
    const st = (await state(c)).state;
    expect(st === "awaiting_payment", `checkout moved to ${st}`);
    // The real customer can still pay: the forged payment didn't block the slot.
    for (const a of tx.json.approvals) await fork.send(CUSTOMERS[1]!, a.token, a.data);
    const real2 = await fork.send(CUSTOMERS[1]!, tx.json.to, tx.json.data);
    expect(real2.ok, "the real payment was blocked");
    return `ignored (still ${st}); the real payment then went through`;
  });

  await scenario("attack: a stranger tries to convert or take coins sitting on a forwarder", async () => {
    const c = await checkout(2_000, "Order X2");
    await quote(c, T.USDC, "deposit");
    const fw = (await state(c) as Record<string, unknown>).forwarder as { ref: Hex; payout_address: Hex; token: Hex };
    const intent = { ref: fw.ref, merchant: fw.payout_address, token: fw.token };
    const thief = CUSTOMERS[2]!;
    const a = await fork.attempt(thief, factory, encodeFunctionData({ abi: Factory.abi, functionName: "flushSwap", args: [intent, T.USDT, "0x", 0n] }));
    const b = await fork.attempt(thief, factory, encodeFunctionData({ abi: Factory.abi, functionName: "rescue", args: [intent, T.USDT] }));
    const forged = { ...intent, merchant: thief as Hex };
    const d = await fork.attempt(thief, factory, encodeFunctionData({ abi: Factory.abi, functionName: "flush", args: [forged] }));
    expect(!a.ok && /relayer or merchant only/.test(a.reason), `flushSwap: ${JSON.stringify(a)}`);
    expect(!b.ok && /merchant only/.test(b.reason), `rescue: ${JSON.stringify(b)}`);
    // A different payout address is a different forwarder: flushing it can't touch this one's coins.
    return `convert refused, rescue refused; a forged payout address names an empty forwarder (${d.ok ? "no-op" : "refused"})`;
  });

  await scenario("attack: requests to the signer without the key, too old, replayed or with a changed payout address", async () => {
    const cert = readFileSync(`${WORK}/cert.pem`);
    const post = (path: string, body: string, ts: number, key: string) =>
      new Promise<number>((ok, bad) => {
        const sig = createHmac("sha256", key).update(`${ts}.${path}.${body}`).digest("hex");
        const req = httpsRequest({ host: "127.0.0.1", port: PORTS.signer, path, method: "POST", ca: cert, headers: { "content-type": "application/json", "x-recievr-timestamp": String(ts), "x-recievr-signature": sig } }, (res) => {
          res.resume();
          ok(res.statusCode ?? 0);
        });
        req.on("error", bad);
        req.end(body);
      });
    const now = Math.floor(Date.now() / 1000);
    const pushed = signer.log.find((l) => l.path === "/v1/relay" && l.outcome.endsWith("sent"));
    expect(pushed, "no earlier push to copy");
    const body = pushed.body as { intent: { merchant: string } } & Record<string, unknown>;
    const stolen = JSON.stringify({ ...body, idempotencyKey: `x-${randomBytes(4).toString("hex")}`, intent: { ...body.intent, merchant: CUSTOMERS[3] } });
    const wrongKey = await post("/v1/relay", stolen, now, randomBytes(32).toString("hex"));
    const old = await post("/v1/relay", stolen, now - 600, SIGNER_KEY);
    const changed = await post("/v1/relay", stolen, now, SIGNER_KEY);
    const replay = await post("/v1/relay", JSON.stringify(body), now, SIGNER_KEY);
    const before = signer.log.filter((l) => l.outcome.endsWith("sent")).length;
    expect(wrongKey === 401 && old === 401, `bad key ${wrongKey}, old ${old}`);
    expect(changed === 400, `changed payout address: ${changed}`);
    expect(replay === 200 && signer.log.filter((l) => l.outcome.endsWith("sent")).length === before, "a replay sent again");
    return `wrong key 401, too old 401, changed payout address 400 (refused by the relay check), replay answered with the first transaction`;
  });

  await scenario("attack: a payment transaction for a finished checkout, and a forged webhook", async () => {
    const done = results.find((r) => r.name.startsWith("wallet: pays in USDC"));
    const c = await checkout(1_100, "Order X4");
    await quote(c, T.USDC, "wallet");
    const tx = await call<{ to: string; data: string; approvals: { token: string; data: string }[] }>("POST", "/v1/checkout/pay-tx", { token: c.token, body: {} });
    for (const a of tx.json.approvals) await fork.send(CUSTOMERS[3]!, a.token, a.data);
    expect((await fork.send(CUSTOMERS[3]!, tx.json.to, tx.json.data)).ok, "payment failed");
    await settle(c, ["settled", "paid"]);
    const again = await call("POST", "/v1/checkout/pay-tx", { token: c.token, body: {} });
    expect(again.status >= 400, `pay-tx for a paid checkout: ${again.status}`);
    const h = hooks.find((x) => x.type === "checkout.session.completed");
    expect(h, "no completed webhook to tamper with");
    const tampered = h.raw.replace(/"amount_cents":\d+/, '"amount_cents":999999');
    let refused = false;
    await verifyWebhook(tampered, h.sig, merchant.webhook_secret, 10 ** 9).catch(() => (refused = true));
    expect(refused, "a changed webhook body verified");
    return `pay-tx refused (${again.status}); changed webhook body refused${done ? "" : " (note: earlier USDC wallet scenario missing)"}`;
  });

  await scenario("wallet: an expired price is refused by the contract, nothing moves", async () => {
    const c = await checkout(1_000, "Order B5");
    await quote(c, T.USDC, "wallet");
    const r = await call<{ approvals: { token: string; data: string }[]; to: string; data: string }>("POST", "/v1/checkout/pay-tx", { token: c.token, body: {} });
    await fork.warp(30 * 3600); // past the quote, which the server dated 25 hours ahead
    for (const a of r.json.approvals) await fork.send(CUSTOMERS[4]!, a.token, a.data);
    const b0 = await fork.balance(T.USDC, CUSTOMERS[4]!);
    const x = await fork.attempt(CUSTOMERS[4]!, r.json.to, r.json.data);
    expect(!x.ok && /price expired/.test(x.reason), JSON.stringify(x));
    expect((await fork.balance(T.USDC, CUSTOMERS[4]!)) === b0, "money moved");
    return "refused: price expired";
  });

  await scenario("every webhook is signed and verifies with the server SDK", async () => {
    let bad = 0;
    for (const h of hooks) await verifyWebhook(h.raw, h.sig, merchant.webhook_secret, 10 ** 9).catch(() => bad++);
    expect(hooks.length > 0, "no webhooks arrived");
    expect(bad === 0, `${bad} of ${hooks.length} failed to verify`);
    const kinds = [...new Set(hooks.map((h) => h.type))].sort();
    return `${hooks.length} webhooks verified: ${kinds.join(", ")}`;
  });
} catch (err) {
  console.log(`\nREHEARSAL STOPPED: ${(err as Error).message}`, (err as Error).stack, (err as { cause?: unknown }).cause);
  results.push({ name: "setup", ok: false, detail: (err as Error).message });
} finally {
  await stopApi();
  signer.close();
  sink.close();
  fork.stop();
  upstream.close();
  let sessions = "";
  try {
    sessions = execFileSync("npx", ["tsx", "src/dump.ts"], { cwd: HERE, env: apiEnv(0), encoding: "utf8", timeout: 120_000 }).split("\n").filter((l) => l.startsWith("- ")).join("\n");
  } catch (err) {
    sessions = `couldn't read the database: ${(err as Error).message.slice(0, 200)}`;
  }
  const lines = [
    `# Rehearsal ${new Date().toISOString()}`,
    `Arbitrum copied at block ${block}. Router ${router}, factory ${factory}.`,
    "",
    ...results.map((r) => `- ${r.ok ? "PASS" : "FAIL"} ${r.name}${r.detail ? `: ${r.detail}` : ""}`),
    "",
    "## Signer requests",
    ...signer.log.map((l) => `- ${l.path} ${String(l.body.idempotencyKey ?? "")}: ${l.outcome}`),
    "",
    "## Checkouts",
    sessions,
    "",
    "## Notes",
    ...notes.map((n) => `- ${n}`),
  ];
  writeFileSync(`${WORK}/report.md`, lines.join("\n"));
  console.log(`\n${results.filter((r) => r.ok).length} passed, ${results.filter((r) => !r.ok).length} failed. Report: ${WORK}/report.md`);
  process.exit(0);
}
