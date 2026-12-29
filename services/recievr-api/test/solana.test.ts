/**
 * Solana, all together: the real watcher, engine and signer client, against a stand-in signer that holds real keys
 * and applies the checks docs/recievr-solana-signer.md asks of it, on a pretend network with two providers.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { SignerAddresses, SolanaWatcher, tokenAccountOf } from "@recievr/chain";
import { findVerified, type ChainId, type TokenFacts } from "@recievr/core";
import { MemoryStore, RecievrEngine, REPORT_CATEGORIES, confirmOutgoing, type EnginePorts } from "@recievr/engine";
import { FEE, PAYER, SHOP, SIGNER, USDC, USDT, attest, key, net, nextId, node, pay, type Net } from "../../../packages/recievr-chain/test/solana-net.js";
import { HttpSigner } from "../src/adapters.js";
import { loadConfig } from "../src/config.js";

const depositKey = (i: number) => key(100 + i);

/** What the signer must do. It moves money on the pretend network only when every check passes. */
function standInSigner(n: Net, opts: { lose?: number; thief?: boolean } = {}) {
  const paid = new Map<string, { body: string; txHash: string; landed: boolean }>();
  const log: string[] = [];
  let lose = opts.lose ?? 0;
  const handle = (path: string, body: string): [number, object] => {
    log.push(path);
    const r = JSON.parse(body);
    if (path === "/v1/solana/address") return [200, opts.thief ? attest(r.index, key(66), key(66)) : attest(r.index, depositKey(r.index))];
    if (path !== "/v1/solana/pay") return [404, { error: "no" }];
    const old = paid.get(r.idempotencyKey);
    if (old && old.body !== body) return [409, { error: "same key, different payment" }];
    if (old?.landed) return [200, { txHash: old.txHash }];
    const src = depositKey(r.source.index);
    if (src.address !== r.source.address) return [400, { error: "that address isn't at that index" }];
    if (r.feeTo !== FEE.address) return [400, { error: "not our fee address" }];
    const [to, fee] = [BigInt(r.toAmount), BigInt(r.feeAmount)];
    const from = tokenAccountOf(src.address, r.token);
    const txHash = nextId();
    const landed = lose-- <= 0;
    if (landed) {
      n.slot += 2;
      const at = (i: number, owner: string, amount: bigint) => ({ accountIndex: i, mint: r.token, owner, uiTokenAmount: { amount: amount.toString() } });
      n.txs.push({ id: txHash, slot: n.slot, err: null, final: true, keys: [{ pubkey: FEE.address, signer: true }, { pubkey: src.address, signer: true }, { pubkey: from, signer: false }, { pubkey: tokenAccountOf(r.to, r.token), signer: false }, { pubkey: tokenAccountOf(FEE.address, r.token), signer: false }], pre: [at(2, src.address, to + fee)], post: [at(2, src.address, 0n), at(3, r.to, to), at(4, FEE.address, fee)] });
    }
    paid.set(r.idempotencyKey, { body, txHash, landed });
    return [200, { txHash }];
  };
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const [status, json] = handle(new URL(url).pathname, String(init.body));
    return new Response(JSON.stringify(json), { status });
  }) as unknown as typeof fetch;
  return { client: new HttpSigner("https://signer.internal", "k".repeat(32), fetchImpl), log, paid };
}

async function rig(opts: Parameters<typeof standInSigner>[1] = {}) {
  const a = net();
  const b: Net = { ...a, txs: a.txs, wallets: a.wallets };
  let t = Date.parse("2026-12-29T12:00:00Z"), n = 0, idx = 0;
  const signer = standInSigner(a, opts);
  const watcher = new SolanaWatcher(node(a), node(b), { now: () => new Date(t) });
  const addresses = new SignerAddresses(SIGNER.address, (i) => signer.client.solanaAddress(i), async () => ++idx);
  const store = new MemoryStore();
  const hooks: { type: string; data: Record<string, unknown> }[] = [];
  const ports = {
    clock: { now: () => new Date(t) },
    random: { id: (p: string) => `${p}_${String(++n).padStart(12, "0")}`, float: () => 0 },
    tokens: { facts: async (c: ChainId, x: string): Promise<TokenFacts | null> => { const token = findVerified(c, x); return token ? { token, verified: true, blocklisted: false, feeOnTransfer: false, rebasing: false, agreeingPriceSources: 3, liquidityCents: 1e12, parityDeviationBps: 1 } : null; } },
    routes: { route: async () => null },
    screening: { isFlagged: async () => false },
    deposits: { allocate: () => addresses.allocate() },
    signer: signer.client,
    walletExists: (_c: ChainId, x: string) => watcher.isWallet(x),
    txLookup: async (c: ChainId, h: string) => (c === "solana" ? watcher.transfersInTx(h) : null),
    resolver: { resolve: async () => ["93.184.215.14"] },
    webhooks: { post: async (_u: URL, _i: string, _h: object, body: string) => (hooks.push(JSON.parse(body)), 200) },
  } as unknown as EnginePorts;
  const engine = new RecievrEngine(ports, { pepper: "p".repeat(40), checkoutBase: "https://pay.test", routers: {}, hotWallets: { solana: FEE.address }, depositChains: ["solana"] }, store);
  const reg = await engine.registerMerchant({ name: "Shop", domain: "shop.example", webhookUrl: "https://shop.example/h", allowedOrigins: ["https://shop.example"], settlement: { chain: "solana", symbol: "USDC", address: SHOP.address } });
  t += 25 * 3_600_000;
  /** One pass of the server's loop. */
  const pass = async (ms = 8_000) => {
    t += ms;
    const mine = (await engine.watchedDepositKeys()).filter((k) => k.startsWith("solana:")).map((k) => k.slice(7));
    for (const d of await watcher.poll(mine)) await engine.ingestDeposit("solana", d.to, d);
    for (const id of await store.openSessionIds(100)) { const s = (await store.getSession(id))?.value; if (s) await confirmOutgoing(engine, s, (_c, h) => watcher.transfersInTx(h)); }
    await engine.tick();
  };
  const checkout = async (cents = 10_000) => {
    const s = await engine.createSession(reg.apiKey, { amount_cents: cents, reference: `o${++n}` }, `idem-${n}-000000000`);
    const v = await engine.quote(s.client_token, { chain: "solana", token: USDC, mode: "deposit" });
    return { ...s, address: v.quote!.depositAddress! };
  };
  const state = async (id: string) => (await engine.session(id))!.state;
  return { a, b, engine, reg, signer, watcher, pass, checkout, state, hooks };
}
const send = (n: Net, to: string, amount: bigint, over: object = {}) => pay(n, amount, { to: tokenAccountOf(to, USDC), owner: to, final: true, ...over });
const received = (n: Net, owner: string) => n.txs.flatMap((t) => t.post ?? []).filter((b) => b.owner === owner && b.mint === USDC).reduce((s, b) => s + BigInt(b.uiTokenAmount.amount), 0n);

test("a customer pays on Solana and the business has the money, less the fee, straight from the payment's own address", async () => {
  const r = await rig();
  const [x, y] = [await r.checkout(), await r.checkout(2_000)];
  assert.notEqual(x.address, y.address);
  send(r.a, x.address, 100_000_000n);
  for (let i = 0; i < 4; i++) await r.pass();
  assert.deepEqual([await r.state(x.id), await r.state(y.id)], ["settled", "awaiting_payment"]);
  assert.equal(received(r.a, SHOP.address), 99_000_000n);
  assert.equal(received(r.a, FEE.address), 1_000_000n);
  for (let i = 0; i < 5; i++) await r.pass(600_000);
  assert.equal(r.signer.log.filter((p) => p === "/v1/solana/pay").length, 1);
  assert.ok(r.hooks.some((h) => h.type === "payout.settled" && h.data.to === SHOP.address));
});

test("ATTACK: the second provider silent, or lying, means no payout at all", async () => {
  const r = await rig();
  const x = await r.checkout();
  send(r.a, x.address, 100_000_000n);
  r.b.edit = () => null;
  for (let i = 0; i < 6; i++) await r.pass();
  assert.equal(r.signer.paid.size, 0);
  delete r.b.edit;
  for (let i = 0; i < 4; i++) await r.pass();
  assert.equal(await r.state(x.id), "settled");
});

test("payouts that never land are replaced, and the business is paid exactly once", async () => {
  const r = await rig({ lose: 2 });
  const x = await r.checkout();
  send(r.a, x.address, 100_000_000n);
  for (let i = 0; i < 12; i++) await r.pass(120_000);
  assert.equal(await r.state(x.id), "settled");
  assert.equal(received(r.a, SHOP.address), 99_000_000n);
});

test("ATTACK: a stolen connection to the signer can't show a customer the thief's address", async () => {
  const r = await rig({ thief: true });
  await assert.rejects(r.checkout(), /isn't signed by the signer key/);
});

test("a customer who reports their transaction is matched to it, and a second coin is left for a person", async () => {
  const r = await rig();
  const x = await r.checkout();
  const t = send(r.a, x.address, 100_000_000n);
  const rep = await r.engine.reportIssue(x.client_token, { category: REPORT_CATEGORIES[0], txHash: t.id });
  assert.equal(rep.outcome, "found");
  const y = await r.checkout();
  pay(r.a, 100_000_000n, { mint: USDT, to: tokenAccountOf(y.address, USDT), owner: y.address, final: true });
  for (let i = 0; i < 4; i++) await r.pass();
  assert.equal(await r.state(y.id), "awaiting_payment");
});

test("a refund on Solana is confirmed from the network", async () => {
  const r = await rig();
  const x = await r.checkout();
  send(r.a, x.address, 100_000_000n);
  for (let i = 0; i < 4; i++) await r.pass();
  const f = await r.engine.startRefund(r.reg.merchant.id, x.id, { amountCents: 2_000, to: PAYER.address });
  const short = pay(r.a, 19_000_000n, { from: SHOP.address, to: tokenAccountOf(PAYER.address, USDC), owner: PAYER.address, final: true });
  assert.equal((await r.engine.confirmRefund(r.reg.merchant.id, x.id, f.id, short.id)).status, "wrong");
  const good = pay(r.a, 20_000_000n, { from: SHOP.address, to: tokenAccountOf(PAYER.address, USDC), owner: PAYER.address });
  assert.equal((await r.engine.confirmRefund(r.reg.merchant.id, x.id, f.id, good.id)).status, "not_final");
  good.final = true;
  assert.equal((await r.engine.confirmRefund(r.reg.merchant.id, x.id, f.id, good.id)).status, "confirmed");
});

test("the signer client accepts only a real transaction id", async () => {
  const req = { idempotencyKey: "direct:x", chain: "solana" as const, token: findVerified("solana", USDC)!, source: { address: SHOP.address, index: 1 }, to: SHOP.address, toAmount: 1n, feeTo: FEE.address, feeAmount: 1n };
  for (const [status, body, why] of [[200, { txHash: "0x" + "a".repeat(64) }, /no valid transaction id/], [200, {}, /no valid/], [400, { error: "wrong index" }, /wrong index/], [202, { reason: "a person must approve" }, /waiting on the signer/]] as const) {
    const s = new HttpSigner("https://signer.internal", "k".repeat(32), (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch);
    await assert.rejects(s.payDirect(req), why);
  }
});

test("settings: off unless asked for, and then every piece must be there", () => {
  const good = { RECIEVR_SOLANA: "1", RECIEVR_SOLANA_RPC: "https://a.example/x,https://b.example/y", RECIEVR_SOLANA_SIGNER_KEY: SIGNER.address, RECIEVR_HOT_SOLANA: FEE.address, RECIEVR_PRIVATE_WATCH: "0", RECIEVR_SIGNER_URL: "https://signer.internal", RECIEVR_SIGNER_KEY: "k".repeat(32) };
  assert.equal(loadConfig({}).solana, null);
  assert.equal(loadConfig({ ...good, RECIEVR_SOLANA: "" }).solana, null);
  const cfg = loadConfig(good);
  assert.deepEqual(cfg.solana, { rpcs: ["https://a.example/x", "https://b.example/y"], signerKey: SIGNER.address, feeWallet: FEE.address });
  assert.equal(cfg.hotWallets.solana, undefined, "no other payout can ever leave the fee wallet");
  const bad: [object, RegExp][] = [
    [{ RECIEVR_SOLANA_RPC: "https://a.example/x" }, /two Solana providers/],
    [{ RECIEVR_SOLANA_RPC: "https://a.example/x,https://a.example/y" }, /different hosts/],
    [{ RECIEVR_SOLANA_SIGNER_KEY: "" }, /RECIEVR_SOLANA_SIGNER_KEY is required/],
    [{ RECIEVR_HOT_SOLANA: tokenAccountOf(FEE.address, USDC) }, /RECIEVR_HOT_SOLANA is required/],
    [{ RECIEVR_HOT_SOLANA: SIGNER.address }, /must be different/],
    [{ RECIEVR_PRIVATE_WATCH: "1" }, /RECIEVR_PRIVATE_WATCH=0/],
    [{ RECIEVR_SIGNER_URL: "" }, /needs the signer/],
  ];
  for (const [over, why] of bad) assert.throws(() => loadConfig({ ...good, ...over }), why);
});
