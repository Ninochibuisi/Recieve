import assert from "node:assert/strict";
import { test } from "node:test";
import { NATIVE, findVerified, settlementAsset, type Token } from "@recieve/core";
import { JsonRpc, LivePrices, OnChainRoutes, RpcError, call, decString, encAddress, encUint, readFeed, selector, type FeedCandidate } from "../src/index.js";

/* ---------- a fake node ---------- */

type Handler = (to: string, data: string) => string;
function fakeNode(handler: Handler, opts: { status?: number; badId?: boolean; big?: boolean } = {}): typeof fetch {
  return (async (_url: string, init: RequestInit) => {
    const req = JSON.parse(String(init.body));
    if (init.redirect !== "error") throw new Error("client must refuse redirects");
    if (opts.status) return new Response("nope", { status: opts.status });
    if (opts.big) return new Response("x".repeat(2_000_000), { status: 200 });
    let result: string;
    try {
      result = handler(req.params[0].to.toLowerCase(), req.params[0].data);
    } catch (e) {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: 3, message: (e as Error).message } }));
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: opts.badId ? req.id + 1 : req.id, result }));
  }) as unknown as typeof fetch;
}

const NOW = new Date("2026-12-02T12:00:00Z");
const sec = (d: Date) => BigInt(Math.floor(d.getTime() / 1000));
const word = (n: bigint) => (n < 0n ? (2n ** 256n + n) : n).toString(16).padStart(64, "0");
const round = (answer: bigint, updated: Date, roundId = 10n, answeredIn = 10n) => "0x" + [roundId, answer, sec(updated), sec(updated), answeredIn].map(word).join("");
const strResult = (s: string) => "0x" + word(32n) + word(BigInt(s.length)) + Buffer.from(s).toString("hex").padEnd(64, "0");

/* ---------- encoding ---------- */

test("function selectors match the well-known values", () => {
  assert.equal(selector("decimals()"), "313ce567");
  assert.equal(selector("description()"), "7284e416");
  assert.equal(selector("latestRoundData()"), "feaf968c");
  assert.equal(selector("balanceOf(address)"), "70a08231");
  assert.equal(selector("quoteExactInputSingle((address,address,uint256,uint24,uint160))"), "c6a5026a");
});

test("encoding refuses bad input and decodes strings", () => {
  assert.throws(() => encAddress("0x123"));
  assert.throws(() => encUint(-1n));
  assert.equal(decString(strResult("ETH / USD")), "ETH / USD");
  assert.equal(call("decimals()"), "0x313ce567");
});

/* ---------- RPC client defences ---------- */

test("the RPC client only accepts plain https endpoints", () => {
  assert.throws(() => new JsonRpc(["http://node.example/rpc"]));
  assert.throws(() => new JsonRpc(["https://user:pw@node.example"]));
  assert.throws(() => new JsonRpc([]));
});

test("mismatched ids, oversized bodies and HTTP errors are rejected", async () => {
  const ok: Handler = () => "0x" + word(8n);
  await assert.rejects(new JsonRpc(["https://a.example"], { fetchImpl: fakeNode(ok, { badId: true }) }).ethCall("0x" + "1".repeat(40), "0x"), /mismatched/);
  await assert.rejects(new JsonRpc(["https://a.example"], { fetchImpl: fakeNode(ok, { big: true }) }).ethCall("0x" + "1".repeat(40), "0x"), /too large/);
  await assert.rejects(new JsonRpc(["https://a.example"], { fetchImpl: fakeNode(ok, { status: 502 }) }).ethCall("0x" + "1".repeat(40), "0x"), /http 502/);
});

test("a failing node falls over to the next one, but a contract revert does not", async () => {
  let calls = 0;
  const flaky = (async (url: string, init: RequestInit) => {
    calls++;
    if (url.includes("down")) return new Response("x", { status: 503 });
    return fakeNode(() => "0x" + word(1n))(url, init);
  }) as unknown as typeof fetch;
  const rpc = new JsonRpc(["https://down.example", "https://up.example"], { fetchImpl: flaky });
  assert.equal(await rpc.ethCall("0x" + "1".repeat(40), "0x"), "0x" + word(1n));
  assert.equal(calls, 2);
  const reverting = new JsonRpc(["https://a.example", "https://b.example"], {
    fetchImpl: fakeNode(() => {
      throw new Error("execution reverted");
    }),
  });
  await assert.rejects(reverting.ethCall("0x" + "1".repeat(40), "0x"), (e) => e instanceof RpcError && e.code === 3);
});

/* ---------- oracle readings ---------- */

const FEED: FeedCandidate = { asset: "ETH", chain: "arbitrum", address: "0x639Fe6ab55C921f74e7fac1ee960C0B6293ba612", description: "ETH / USD", heartbeat: 86400 };
const rpcWith = (h: Handler) => new JsonRpc(["https://n.example"], { fetchImpl: fakeNode(h) });

test("oracle answers are refused when stale, negative, unfinished or from the future", async () => {
  const fresh = new Date(NOW.getTime() - 600_000);
  assert.equal((await readFeed(rpcWith(() => round(166_700_000_000n, fresh)), FEED, NOW)).microUsd, 1_667_000_000n);
  await assert.rejects(readFeed(rpcWith(() => round(166_700_000_000n, new Date(NOW.getTime() - 2 * 86400_000))), FEED, NOW), /stale/);
  await assert.rejects(readFeed(rpcWith(() => round(-1n, fresh)), FEED, NOW), /non-positive/);
  await assert.rejects(readFeed(rpcWith(() => round(1n, fresh, 11n, 10n)), FEED, NOW), /unfinished/);
  await assert.rejects(readFeed(rpcWith(() => round(1n, new Date(NOW.getTime() + 3600_000))), FEED, NOW), /future/);
});

/* ---------- prices and routes ---------- */

/** poolPrice: USDC base units paid per whole ETH by the fake pool. */
function world(feeds: Record<string, bigint>, poolPrice?: bigint) {
  const candidates: FeedCandidate[] = Object.keys(feeds).map((k, i) => {
    const [asset, chain] = k.split("@") as [string, "arbitrum" | "base" | "ethereum"];
    return { asset, chain, address: "0x" + String(i + 1).padStart(40, "0"), description: `${asset} / USD`, heartbeat: 86400 };
  });
  const byAddr = new Map(candidates.map((c) => [c.address.toLowerCase(), c]));
  const handler: Handler = (to, data) => {
    const f = byAddr.get(to);
    if (f) {
      if (data.startsWith("0x7284e416")) return strResult(f.description);
      if (data.startsWith("0x313ce567")) return "0x" + word(8n);
      if (data.startsWith("0xfeaf968c")) return round((feeds[`${f.asset}@${f.chain}`] as bigint) * 100n, new Date(NOW.getTime() - 60_000));
    }
    if (data.startsWith("0xc6a5026a") && poolPrice !== undefined) {
      const amountIn = BigInt("0x" + data.slice(10 + 128, 10 + 192));
      return "0x" + [(amountIn * poolPrice) / 10n ** 18n, 0n, 0n, 0n].map(word).join("");
    }
    throw new Error("execution reverted");
  };
  const rpc = rpcWith(handler);
  const rpcs = { arbitrum: rpc, base: rpc, ethereum: rpc };
  const prices = new LivePrices(rpcs, { clock: () => NOW });
  return { prices, rpcs, candidates };
}

test("a price needs two agreeing sources", async () => {
  const two = world({ "ETH@ethereum": 1_667_000_000n, "ETH@arbitrum": 1_668_000_000n });
  await two.prices.init(two.candidates);
  const p = await two.prices.price("ETH");
  assert.ok(p.ok && p.microUsd === 1_667_500_000n, JSON.stringify(p, (_k, v) => (typeof v === "bigint" ? String(v) : v)));
  const one = world({ "ETH@arbitrum": 1_668_000_000n });
  await one.prices.init(one.candidates);
  assert.deepEqual((await one.prices.price("ETH")).ok, false);
  const split = world({ "ETH@ethereum": 1_667_000_000n, "ETH@arbitrum": 1_800_000_000n });
  await split.prices.init(split.candidates);
  const s = await split.prices.price("ETH");
  assert.ok(!s.ok && s.reason === "sources_disagree");
});

test("a feed that describes itself wrongly is dropped at startup", async () => {
  const w = world({ "ETH@ethereum": 1n, "ETH@arbitrum": 1n });
  const bad = w.candidates.map((c, i) => (i === 0 ? { ...c, description: "BTC / USD" } : c));
  const r = await w.prices.init(bad);
  assert.equal(r.verified, 1);
  assert.match(r.dropped[0] ?? "", /expected "BTC \/ USD"/);
});

const ethArb = findVerified("arbitrum", NATIVE) as Token;
const usdcArb = settlementAsset("arbitrum", "USDC");
const btc = findVerified("bitcoin", NATIVE) as Token;

test("a same-chain route uses the live pool and measures impact against the oracle", async () => {
  // oracle: ETH $2,000, USDC $1; the pool pays $1,980 (1% under), so 0.05 ETH -> 99 USDC
  const w = world({ "ETH@ethereum": 2_000_000_000n, "ETH@arbitrum": 2_000_000_000n, "USDC@ethereum": 1_000_000n, "USDC@arbitrum": 1_000_000n }, 1_980_000_000n);
  await w.prices.init(w.candidates);
  const routes = new OnChainRoutes(w.prices, w.rpcs);
  const r = await routes.route(ethArb, usdcArb, 5n * 10n ** 16n);
  assert.ok(r);
  assert.equal(r.expectedOut, 99_000_000n);
  assert.equal(r.priceImpactBps, 100);
  assert.equal(r.crossChain, false);
});

test("a pool paying far more than the oracle is treated as manipulated and refused", async () => {
  // the pool pays $3,000 while both oracles say $2,000: the price itself is refused (sources disagree), so no route
  const w = world({ "ETH@ethereum": 2_000_000_000n, "ETH@arbitrum": 2_000_000_000n, "USDC@ethereum": 1_000_000n, "USDC@arbitrum": 1_000_000n }, 3_000_000_000n);
  await w.prices.init(w.candidates);
  const p = await w.prices.price("ETH");
  assert.ok(!p.ok);
  assert.equal(await new OnChainRoutes(w.prices, w.rpcs).route(ethArb, usdcArb, 5n * 10n ** 16n), null);
});

test("another chain is priced from the oracles less a conversion margin", async () => {
  const w = world({ "BTC@ethereum": 60_000_000_000n, "BTC@arbitrum": 60_000_000_000n, "USDC@ethereum": 1_000_000n, "USDC@arbitrum": 1_000_000n });
  await w.prices.init(w.candidates);
  const r = await new OnChainRoutes(w.prices, w.rpcs).route(btc, usdcArb, 100_000n); // 0.001 BTC = $60
  assert.ok(r);
  assert.equal(r.crossChain, true);
  assert.equal(r.expectedOut, 59_760_000n); // $60 less 0.4%
});

test("node addresses: https anywhere, plain http only to this machine", () => {
  assert.doesNotThrow(() => new JsonRpc(["https://arb1.arbitrum.io/rpc"]));
  assert.doesNotThrow(() => new JsonRpc(["http://127.0.0.1:8545"]));
  assert.doesNotThrow(() => new JsonRpc(["http://localhost:8545/rpc"]));
  for (const bad of ["http://arb1.arbitrum.io/rpc", "http://10.0.0.5:8545", "http://127.0.0.1.evil.com", "http://localhost@evil.com", "ftp://127.0.0.1"]) assert.throws(() => new JsonRpc([bad]), RangeError, bad);
});
