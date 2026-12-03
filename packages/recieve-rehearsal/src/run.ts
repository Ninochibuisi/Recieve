/**
 * Production rehearsal. Everything real except the chain is a local copy of
 * Arbitrum (real USDC, USDT, ETH, ARB and Uniswap pools, copied from the live
 * chain) and the signer is a stand-in that enforces the documented checks.
 *
 *   - the real Recieve API process (services/recieve-api/src/main.ts), its
 *     background loop, chain watchers, local encrypted database and restarts
 *   - the real tunnel contracts, deployed on the copy
 *   - customers paying from wallets and by address, a merchant receiving
 *     signed webhooks, verified with the server SDK
 *
 * Run: pnpm --filter @recieve/rehearsal rehearse
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { HDKey } from "@scure/bip32";
import { mnemonicToSeedSync } from "@scure/bip39";
import { forwarderAddress } from "@recieve/chain";
import { verifyWebhook } from "@recieve/node";
import { encodeDeployData, encodeFunctionData, getAddress, type Abi, type Hex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { ERC20, Fork } from "./fork.js";
import { startSigner } from "./signer.js";
import { startUpstream } from "./upstream.js";

const HERE = new URL("..", import.meta.url).pathname;
const ROOT = new URL("../../../", import.meta.url).pathname;
const WORK = process.env.REHEARSAL_DIR ?? `${HERE}.rehearsal`;
const art = JSON.parse(readFileSync(`${ROOT}packages/recieve-contracts/src/artifacts.json`, "utf8")) as Record<string, { abi: Abi; bytecode: Hex }>;
const Router = art.RecieveRouter!;
const Factory = art.RecieveForwarderFactory!;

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
  }
}
function expect(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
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
    hooks.push({ raw, sig: String(req.headers["recieve-signature"] ?? ""), type: j.type, data: j.data });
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
  { token: T.USDC, feed: "0x50834F3163758fcC1Df9973b6e91f0F0F0434aD3", maxAge: 86_400 + 1_800 },
  { token: T.USDT, feed: "0x3f3f5dF88dC9F13eac63DF89EC16ef6e7E25DdE7", maxAge: 86_400 + 1_800 },
  { token: T.ARB, feed: "0xb2A824043730FE05F3DA2efaFa1CBbe83fa548D6", maxAge: 86_400 + 1_800 },
  { token: T.WETH, feed: "0x639Fe6ab55C921f74e7fac1ee960C0B6293ba612", maxAge: 86_400 + 1_800 },
];
const SEQUENCER_FEED = "0xFdB631F5EE196F0ed6FAa767959853A9F217697D";
const factory = await fork.deploy(DEPLOYER, encodeDeployData({ abi: Factory.abi, bytecode: Factory.bytecode, args: [TREASURY, SWAP_ROUTER_02, RELAYER, SEQUENCER_FEED, FEEDS] }));
console.log(`router ${router}\nfactory ${factory}\nmerchant ${MERCHANT}`);
const signer = startSigner({ port: PORTS.signer, key: SIGNER_KEY, cert: `${WORK}/cert.pem`, keyFile: `${WORK}/key.pem`, fork, factory, relayer: RELAYER });

const root = HDKey.fromMasterSeed(mnemonicToSeedSync(DEV_MNEMONIC));
const DATA_KEY = `k1:${randomBytes(32).toString("base64")}`;
let api: ChildProcess | null = null;
let apiRun = 0;
async function startApi(clockOffsetMs: number) {
  const out = createWriteStream(`${WORK}/api-${++apiRun}.log`);
  api = spawn("npx", ["tsx", "src/main.ts"], {
    cwd: `${ROOT}services/recieve-api`,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      NODE_ENV: "development",
      NODE_USE_ENV_PROXY: "1",
      NO_PROXY: "127.0.0.1,localhost",
      no_proxy: "127.0.0.1,localhost",
      NODE_EXTRA_CA_CERTS: `${WORK}/cert.pem`,
      PORT: String(PORTS.api),
      RECIEVE_ADMIN_PORT: String(PORTS.api + 10),
      RECIEVE_DATA_DIR: `${WORK}/db`,
      RECIEVE_DATA_KEY: DATA_KEY,
      RECIEVE_ALLOW_ONBOARDING: "1",
      RECIEVE_ADMIN_TOKEN: ADMIN,
      RECIEVE_RPC_ARBITRUM: fork.url,
      RECIEVE_XPUB_ARBITRUM: root.derive("m/44'/60'/0'/1").publicExtendedKey,
      RECIEVE_VAULT_XPUB_ARBITRUM: root.derive("m/44'/60'/0'/2").publicExtendedKey,
      RECIEVE_HOT_ARBITRUM: ACC(4),
      RECIEVE_ROUTER_ARBITRUM: router,
      RECIEVE_TUNNEL_FACTORY_ARBITRUM: factory,
      RECIEVE_SIGNER_URL: `https://127.0.0.1:${PORTS.signer}`,
      RECIEVE_SIGNER_KEY: SIGNER_KEY,
      RECIEVE_DEV_WEBHOOK_SINK: `http://127.0.0.1:${PORTS.sink}/hooks`,
      RECIEVE_DEV_CLOCK_OFFSET_MS: String(clockOffsetMs),
      RECIEVE_FORWARD_DELAY_SECONDS: "0,0",
    },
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
  await scenario("wallet payment while the payout address is in its 24-hour wait", async () => {
    const c = await checkout(2_500, "Order A2");
    await quote(c, T.USDC, "wallet");
    const before = await fork.balance(T.USDC, MERCHANT);
    const p = await payFromWallet(c, CUSTOMERS[0]!);
    const got = (await fork.balance(T.USDC, MERCHANT)) - before;
    notes.push(`Wallet payments reached a payout address added ${"<"}24 hours ago (tx ok: ${p.ok}, merchant received ${fmt(got)} USDC). The forwarder path waits out the lock; the router path does not.`);
    return `tx ${p.ok ? "went through" : "reverted"}; merchant received ${fmt(got)} USDC`;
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
    const first = await settle(c, ["underpaid"], 90);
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
    const ref = (view as Record<string, unknown>).tunnel as { ref?: string } | undefined;
    expect(ref?.ref, "the merchant isn't told the checkout reference a rescue needs (session view has no tunnel details)");
    const intent = { ref: ref.ref as Hex, merchant: MERCHANT as Hex, token: T.USDC as Hex };
    expect(forwarderAddress(factory, intent).toLowerCase() === q.depositAddress!.toLowerCase(), "reference doesn't match the address");
    await fork.act(MERCHANT);
    const r = await fork.send(MERCHANT, factory, encodeFunctionData({ abi: Factory.abi, functionName: "rescue", args: [intent, T.ARB] }));
    expect(r.ok, "rescue reverted");
    return `merchant took back ${fmt(await fork.balance(T.ARB, MERCHANT), 18)} ARB (less the fee)`;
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
  const lines = [
    `# Rehearsal ${new Date().toISOString()}`,
    `Arbitrum copied at block ${block}. Router ${router}, factory ${factory}.`,
    "",
    ...results.map((r) => `- ${r.ok ? "PASS" : "FAIL"} ${r.name}${r.detail ? `: ${r.detail}` : ""}`),
    "",
    "## Signer requests",
    ...signer.log.map((l) => `- ${l.path} ${String(l.body.idempotencyKey ?? "")}: ${l.outcome}`),
    "",
    "## Notes",
    ...notes.map((n) => `- ${n}`),
  ];
  writeFileSync(`${WORK}/report.md`, lines.join("\n"));
  console.log(`\n${results.filter((r) => r.ok).length} passed, ${results.filter((r) => !r.ok).length} failed. Report: ${WORK}/report.md`);
  process.exit(0);
}
