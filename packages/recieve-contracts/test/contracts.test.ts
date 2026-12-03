/**
 * The tunnel contracts on a local chain: money goes from the customer to the
 * merchant, 0.5% to Recieve, and nothing can send it anywhere else.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { FEE_BPS } from "@recieve/core";
import { parsePaidLog, encodeFlush, encodeFlushSwap, encodeRouterPay, encodeRouterPayWithSwap, forwarderAddress, intentHash, PAID_TOPIC, FORWARDED_TOPIC } from "@recieve/chain";
import { encodeFunctionData, getAddress, keccak256, encodeAbiParameters } from "viem";
import { Chain, addr, events, type Art } from "./evm.js";

const arts = JSON.parse(readFileSync(new URL("../src/artifacts.json", import.meta.url), "utf8")) as Record<"RecieveRouter" | "RecieveForwarderFactory" | "RecieveForwarder", Art>;
const mocks = JSON.parse(readFileSync(new URL("./mocks.json", import.meta.url), "utf8")) as Record<"MockToken" | "MockSwapRouter", Art>;
const { RecieveRouter: Router, RecieveForwarderFactory: Factory, RecieveForwarder: Forwarder } = arts;
const { MockToken: Token, MockSwapRouter: Swap } = mocks;

const TREASURY = addr(0x7e);
const RELAYER = addr(0x9e);
const MERCHANT = addr(0x3e);
const CUSTOMER = addr(0xc0);
const STRANGER = addr(0x66);
const USDC = (n: number) => BigInt(Math.round(n * 1e6));
const E18 = 10n ** 18n;
const REF = keccak256("0x01");

async function world() {
  const c = await Chain.start();
  const usdc = await c.deploy(Token, [false]);
  const usdt = await c.deploy(Token, [true]);
  const link = await c.deploy(Token, [false]);
  const weth = await c.deploy(Token, [false]);
  const swap = await c.deploy(Swap);
  await c.must(Token, usdc, "mint", [swap, USDC(1_000_000)], CUSTOMER);
  const router = await c.deploy(Router, [TREASURY, swap, weth]);
  const factory = await c.deploy(Factory, [TREASURY, swap, RELAYER]);
  const bal = async (t: string, who: string) => c.read<bigint>(Token, t, "balanceOf", [who]);
  return { c, usdc, usdt, link, weth, swap, router, factory, bal };
}

const path = (a: string, b: string) => `0x${a.slice(2)}0001f4${b.slice(2)}` as `0x${string}`;

test("the fee is 0.5% in the contracts' code and matches the server", async () => {
  const w = await world();
  assert.equal(FEE_BPS, 50);
  assert.equal(await w.c.read<bigint>(Router, w.router, "FEE_BPS"), BigInt(FEE_BPS));
  const impl = await w.c.read<string>(Factory, w.factory, "implementation");
  assert.equal(await w.c.read<bigint>(Forwarder, impl, "FEE_BPS"), BigInt(FEE_BPS));
});

/* ---------- paying from a wallet ---------- */

test("wallet payment in the merchant's token: 99.5% to the merchant, 0.5% to Recieve, once", async () => {
  const w = await world();
  await w.c.must(Token, w.usdc, "mint", [CUSTOMER, USDC(500)], CUSTOMER);
  await w.c.must(Token, w.usdc, "approve", [w.router, USDC(129)], CUSTOMER);
  const p = { ref: REF, merchant: MERCHANT, token: w.usdc, amount: USDC(129), deadline: w.c.time() + 600 };
  const data = encodeRouterPay(p);
  assert.equal(data, encodeFunctionData({ abi: Router.abi, functionName: "pay", args: [{ ...p, deadline: BigInt(p.deadline) }] }), "our encoding matches the contract");
  const r = await w.c.raw(CUSTOMER, w.router, data as `0x${string}`);
  assert.ok(r.ok, r.error);
  assert.equal(await w.bal(w.usdc, MERCHANT), USDC(128.355));
  assert.equal(await w.bal(w.usdc, TREASURY), USDC(0.645));
  assert.equal(await w.bal(w.usdc, w.router), 0n, "the router keeps nothing");
  const ev = events(Router, r.logs).find((e) => e.eventName === "Paid")!;
  assert.equal(ev.args.ref, REF);
  assert.equal(ev.args.merchantAmount, USDC(128.355));
  assert.equal(ev.args.feeAmount, USDC(0.645));
  assert.equal(r.logs.find((l) => l.topics[0] === PAID_TOPIC)?.address, w.router.toLowerCase());
  const raw = r.logs.find((l) => l.topics[0] === PAID_TOPIC)!;
  const H = `0x${"ab".repeat(32)}`;
  const parsed = parsePaidLog("arbitrum", { ...raw, blockNumber: "0x10", blockHash: H, transactionHash: `0x${"cd".repeat(32)}`, logIndex: "0x2" }, 0x30, H, true)!;
  assert.deepEqual(
    { ref: parsed.ref, payer: parsed.payer, merchant: parsed.merchant, token: parsed.token, merchantAmount: parsed.merchantAmount, feeAmount: parsed.feeAmount, depth: parsed.depth, canonical: parsed.canonical },
    { ref: REF, payer: getAddress(CUSTOMER), merchant: getAddress(MERCHANT), token: getAddress(w.usdc), merchantAmount: USDC(128.355), feeAmount: USDC(0.645), depth: 0x20, canonical: true },
    "the server reads the router's log exactly",
  );

  await w.c.must(Token, w.usdc, "approve", [w.router, USDC(129)], CUSTOMER);
  const again = await w.c.raw(CUSTOMER, w.router, data as `0x${string}`);
  assert.equal(again.ok, false);
  assert.equal(again.error, "already paid", "a second click can't charge twice");
});

test("a stranger who copies a checkout's ref can't block the real payment", async () => {
  const w = await world();
  const STRANGER = addr(0x5e);
  await w.c.must(Token, w.usdc, "mint", [STRANGER, USDC(1)], STRANGER);
  await w.c.must(Token, w.usdc, "approve", [w.router, USDC(1)], STRANGER);
  const deadline = w.c.time() + 600;
  const grief = await w.c.raw(STRANGER, w.router, encodeRouterPay({ ref: REF, merchant: STRANGER, token: w.usdc, amount: 1n, deadline }) as `0x${string}`);
  assert.ok(grief.ok, "the stranger's own payment goes through, to themselves");
  await w.c.must(Token, w.usdc, "mint", [CUSTOMER, USDC(129)], CUSTOMER);
  await w.c.must(Token, w.usdc, "approve", [w.router, USDC(129)], CUSTOMER);
  const real = await w.c.raw(CUSTOMER, w.router, encodeRouterPay({ ref: REF, merchant: MERCHANT, token: w.usdc, amount: USDC(129), deadline }) as `0x${string}`);
  assert.ok(real.ok, real.error);
  assert.equal(await w.bal(w.usdc, MERCHANT), USDC(128.355));
});

test("wallet payment refuses an expired price and a missing allowance, and moves nothing", async () => {
  const w = await world();
  await w.c.must(Token, w.usdc, "mint", [CUSTOMER, USDC(500)], CUSTOMER);
  const p = { ref: REF, merchant: MERCHANT, token: w.usdc, amount: USDC(129), deadline: w.c.time() - 1 };
  await w.c.must(Token, w.usdc, "approve", [w.router, USDC(129)], CUSTOMER);
  assert.equal((await w.c.raw(CUSTOMER, w.router, encodeRouterPay(p) as `0x${string}`)).error, "price expired");
  const fresh = { ...p, ref: keccak256("0x02"), deadline: w.c.time() + 60, amount: USDC(200) };
  assert.equal((await w.c.raw(CUSTOMER, w.router, encodeRouterPay(fresh) as `0x${string}`)).ok, false);
  assert.equal(await w.bal(w.usdc, CUSTOMER), USDC(500));
});

test("wallet payment with another coin converts in the same transaction, never below the price", async () => {
  const w = await world();
  await w.c.must(Swap, w.swap, "setRate", [20n, 10n ** 12n], CUSTOMER); // 1 LINK = 20 USDC
  await w.c.must(Token, w.link, "mint", [CUSTOMER, 10n * E18], CUSTOMER);
  const p = { ref: REF, merchant: MERCHANT, token: w.usdc, amount: USDC(100), deadline: w.c.time() + 600 };
  const route = path(w.link, w.usdc);

  await w.c.must(Token, w.link, "approve", [w.router, 5n * E18], CUSTOMER);
  const tooMuch = encodeRouterPayWithSwap({ ...p, amount: USDC(101) }, w.link, 5n * E18, route);
  assert.equal((await w.c.raw(CUSTOMER, w.router, tooMuch as `0x${string}`)).ok, false, "a worse price reverts");
  assert.equal(await w.bal(w.link, CUSTOMER), 10n * E18, "and the customer keeps their coin");

  const wrongRoute = encodeRouterPayWithSwap(p, w.link, 5n * E18, path(w.link, w.usdt));
  assert.equal((await w.c.raw(CUSTOMER, w.router, wrongRoute as `0x${string}`)).error, "route ends elsewhere");

  const data = encodeRouterPayWithSwap(p, w.link, 5n * E18, route);
  assert.equal(data, encodeFunctionData({ abi: Router.abi, functionName: "payWithSwap", args: [{ ...p, deadline: BigInt(p.deadline) }, w.link, 5n * E18, route] }));
  const r = await w.c.raw(CUSTOMER, w.router, data as `0x${string}`);
  assert.ok(r.ok, r.error);
  assert.equal(await w.bal(w.usdc, MERCHANT), USDC(99.5));
  assert.equal(await w.bal(w.usdc, TREASURY), USDC(0.5));
  for (const t of [w.usdc, w.link]) assert.equal(await w.bal(t, w.router), 0n);
  assert.equal(await w.c.read<bigint>(Token, w.link, "allowance", [w.router, w.swap]), 0n, "no allowance is left behind");
});

test("wallet payment with the network's own coin", async () => {
  const w = await world();
  await w.c.must(Swap, w.swap, "setRate", [3000n, 10n ** 12n], CUSTOMER); // 1 ETH = 3000 USDC
  const p = { ref: REF, merchant: MERCHANT, token: w.usdc, amount: USDC(129), deadline: w.c.time() + 600 };
  const amountIn = 43n * 10n ** 15n; // 0.043 ETH = 129 USDC
  const zero = addr(0);
  const data = encodeRouterPayWithSwap(p, zero, amountIn, path(w.weth, w.usdc));
  assert.equal((await w.c.raw(CUSTOMER, w.router, data as `0x${string}`, amountIn - 1n)).error, "wrong value");
  const r = await w.c.raw(CUSTOMER, w.router, data as `0x${string}`, amountIn);
  assert.ok(r.ok, r.error);
  assert.equal(await w.bal(w.usdc, MERCHANT), USDC(128.355));
  assert.equal(await w.c.balance(w.router), 0n);
});

/* ---------- paying to an address ---------- */

test("a forwarder address is known before it exists, and only pushes money to its merchant", async () => {
  const w = await world();
  const intent = { ref: REF, merchant: MERCHANT, token: w.usdc as `0x${string}` };
  const at = forwarderAddress(w.factory, intent);
  assert.equal(at, getAddress(await w.c.read<string>(Factory, w.factory, "addressOf", [intent])), "our address matches the contract's");
  assert.equal(intentHash(intent), keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "address" }, { type: "address" }], [intent.ref, intent.merchant as `0x${string}`, intent.token as `0x${string}`])));
  assert.equal(await w.c.codeAt(at), 0);

  // The customer pays from an exchange: a plain transfer to the address.
  await w.c.must(Token, w.usdc, "mint", [CUSTOMER, USDC(129)], CUSTOMER);
  await w.c.must(Token, w.usdc, "transfer", [at, USDC(129)], CUSTOMER);

  // Anyone may push it on; it can only reach the merchant.
  const data = encodeFlush(intent);
  assert.equal(data, encodeFunctionData({ abi: Factory.abi, functionName: "flush", args: [intent] }));
  const r = await w.c.raw(STRANGER, w.factory, data as `0x${string}`);
  assert.ok(r.ok, r.error);
  assert.equal(await w.bal(w.usdc, MERCHANT), USDC(128.355));
  assert.equal(await w.bal(w.usdc, TREASURY), USDC(0.645));
  assert.equal(await w.bal(w.usdc, at), 0n);
  const ev = events(Factory, r.logs).find((e) => e.eventName === "Forwarded")!;
  assert.equal(getAddress(ev.args.forwarder as string), at);
  assert.ok(r.logs.some((l) => l.topics[0] === FORWARDED_TOPIC));

  // A top-up later goes the same way.
  await w.c.must(Token, w.usdc, "mint", [at, USDC(10)], CUSTOMER);
  assert.ok((await w.c.raw(RELAYER, w.factory, data as `0x${string}`)).ok);
  assert.equal(await w.bal(w.usdc, MERCHANT), USDC(128.355 + 9.95));
});

test("nobody can redirect a forwarder: other intents, direct calls and re-initialising all fail", async () => {
  const w = await world();
  const intent = { ref: REF, merchant: MERCHANT, token: w.usdc as `0x${string}` };
  const at = forwarderAddress(w.factory, intent);
  await w.c.must(Token, w.usdc, "mint", [at, USDC(50)], CUSTOMER);
  // Deploy it by flushing a first payment, then send more.
  await w.c.must(Factory, w.factory, "flush", [intent], STRANGER);
  await w.c.must(Token, w.usdc, "mint", [at, USDC(50)], CUSTOMER);

  const theft = { ...intent, merchant: STRANGER };
  assert.notEqual(forwarderAddress(w.factory, theft), at, "a different destination is a different address");
  assert.equal((await w.c.send(Factory, w.factory, "flush", [theft], STRANGER)).error, "nothing here");
  assert.equal((await w.c.send(Forwarder, at, "flush", [theft], STRANGER)).error, "only through the factory");
  assert.equal((await w.c.send(Forwarder, at, "init", [intentHash(theft)], STRANGER)).error, "only through the factory");
  assert.equal(await w.bal(w.usdc, at), USDC(50), "the money is still there, waiting for its merchant");
});

test("another token at a forwarder is converted by the relayer or the merchant, never below their minimum", async () => {
  const w = await world();
  await w.c.must(Swap, w.swap, "setRate", [20n, 10n ** 12n], CUSTOMER);
  const intent = { ref: REF, merchant: MERCHANT, token: w.usdc as `0x${string}` };
  const at = forwarderAddress(w.factory, intent);
  await w.c.must(Token, w.link, "mint", [at, 5n * E18], CUSTOMER);
  const route = path(w.link, w.usdc);

  const data = encodeFlushSwap(intent, w.link, route, USDC(100));
  assert.equal(data, encodeFunctionData({ abi: Factory.abi, functionName: "flushSwap", args: [intent, w.link, route, USDC(100)] }));
  assert.equal((await w.c.raw(STRANGER, w.factory, data as `0x${string}`)).error, "relayer or merchant only", "a stranger can't pick a bad price");
  assert.equal((await w.c.raw(RELAYER, w.factory, encodeFlushSwap(intent, w.link, route, USDC(101)) as `0x${string}`)).ok, false);
  assert.equal((await w.c.raw(RELAYER, w.factory, encodeFlushSwap(intent, w.link, path(w.link, w.usdt), USDC(1)) as `0x${string}`)).error, "route ends elsewhere");

  const r = await w.c.raw(RELAYER, w.factory, data as `0x${string}`);
  assert.ok(r.ok, r.error);
  assert.equal(await w.bal(w.usdc, MERCHANT), USDC(99.5));
  assert.equal(await w.bal(w.usdc, TREASURY), USDC(0.5));
  assert.equal(await w.bal(w.link, at), 0n);
});

test("the merchant never depends on Recieve: they can convert, or take a stray token as it is", async () => {
  const w = await world();
  const intent = { ref: REF, merchant: MERCHANT, token: w.usdc as `0x${string}` };
  const at = forwarderAddress(w.factory, intent);
  await w.c.must(Token, w.link, "mint", [at, 2n * E18], CUSTOMER);
  assert.equal((await w.c.send(Factory, w.factory, "rescue", [intent, w.link], RELAYER)).error, "merchant only");
  await w.c.must(Factory, w.factory, "rescue", [intent, w.link], MERCHANT);
  assert.equal(await w.bal(w.link, MERCHANT), 2n * E18 - (2n * E18 * 50n) / 10_000n);
  assert.equal(await w.bal(w.link, TREASURY), (2n * E18 * 50n) / 10_000n);
});

test("tokens that return nothing (like USDT) work end to end", async () => {
  const w = await world();
  const intent = { ref: REF, merchant: MERCHANT, token: w.usdt };
  const at = forwarderAddress(w.factory, intent);
  await w.c.must(Token, w.usdt, "mint", [at, USDC(129)], CUSTOMER);
  await w.c.must(Factory, w.factory, "flush", [intent], STRANGER);
  assert.equal(await w.bal(w.usdt, MERCHANT), USDC(128.355));

  await w.c.must(Token, w.usdt, "mint", [CUSTOMER, USDC(129)], CUSTOMER);
  await w.c.must(Token, w.usdt, "approve", [w.router, USDC(129)], CUSTOMER);
  const p = { ref: keccak256("0x09"), merchant: MERCHANT, token: w.usdt, amount: USDC(129), deadline: w.c.time() + 60 };
  assert.ok((await w.c.raw(CUSTOMER, w.router, encodeRouterPay(p) as `0x${string}`)).ok);
  assert.equal(await w.bal(w.usdt, MERCHANT), USDC(128.355 * 2));
});
