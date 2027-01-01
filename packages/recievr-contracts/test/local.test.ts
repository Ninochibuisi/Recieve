/**
 * Local payments on a local chain: a partner's locked dollars go to the business the partner signed for, or back to
 * the partner. Each test named PEN tries to send them somewhere else, or keep them.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parsePaidLog, PAID_TOPIC } from "@recievr/chain";
import { hashTypedData, keccak256, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Chain, addr, events, type Art, type CallResult } from "./evm.js";

const { RecievrLocal: Local } = JSON.parse(readFileSync(new URL("../src/artifacts.json", import.meta.url), "utf8")) as Record<string, Art>;
const { MockToken: Token, ReentrantToken } = JSON.parse(readFileSync(new URL("./mocks.json", import.meta.url), "utf8")) as Record<string, Art>;

const [TREASURY, DESK, RESOLVER, PARTNER, OTHER, SHOP, STRANGER] = [0x7e, 0xde, 0x5e, 0xaa, 0xab, 0x3e, 0x66].map(addr) as [`0x${string}`, `0x${string}`, `0x${string}`, `0x${string}`, `0x${string}`, `0x${string}`, `0x${string}`];
const $ = (n: number) => BigInt(Math.round(n * 1e6));
const signer = privateKeyToAccount(keccak256("0x01"));
const signer2 = privateKeyToAccount(keccak256("0x02"));
const MIN = 60;
type Order = { ref: `0x${string}`; partner: `0x${string}`; merchant: `0x${string}`; amount: bigint; payBy: bigint; terms: `0x${string}` };
const types = {
  Order: [{ name: "ref", type: "bytes32" }, { name: "partner", type: "address" }, { name: "merchant", type: "address" }, { name: "amount", type: "uint256" }, { name: "payBy", type: "uint256" }, { name: "terms", type: "bytes32" }],
  Received: [{ name: "order", type: "bytes32" }],
} as const;

async function world(usdt = false) {
  const c = await Chain.start();
  const usd = (await c.deploy(Token!, [usdt])) as `0x${string}`;
  const local = (await c.deploy(Local!, [usd, TREASURY, DESK, RESOLVER])) as `0x${string}`;
  const domain = { name: "Recievr Local", version: "1", chainId: 1, verifyingContract: local };
  const fund = async (who: string, amount: bigint) => {
    await c.must(Token!, usd, "mint", [who, amount], who);
    await c.must(Token!, usd, "approve", [local, amount], who);
    await c.must(Local!, local, "deposit", [amount], who);
  };
  await fund(PARTNER, $(1000));
  await c.must(Local!, local, "setSigner", [signer.address, $(500), $(800)], PARTNER);
  let n = 0;
  const order = (over: Partial<Order> = {}): Order => ({ ref: keccak256(toHex(++n)), partner: PARTNER, merchant: SHOP, amount: $(100), payBy: BigInt(c.time() + 15 * MIN), terms: keccak256("0xbeef"), ...over });
  const keyOf = (o: Order) => hashTypedData({ domain, types, primaryType: "Order", message: o });
  const sign = (o: Order, by = signer) => by.signTypedData({ domain, types, primaryType: "Order", message: o });
  const received = (key: `0x${string}`, by = signer) => by.signTypedData({ domain, types, primaryType: "Received", message: { order: key } });
  const call = (fn: string, args: unknown[], from: string) => c.send(Local!, local, fn, args, from);
  const reserve = async (over: Partial<Order> = {}) => {
    const o = order(over);
    const r = await call("reserve", [o, await sign(o)], STRANGER);
    assert.ok(r.ok, r.error);
    return { o, key: keyOf(o) };
  };
  const bal = (who: string) => c.read<bigint>(Token!, usd, "balanceOf", [who]);
  const partner = async (who = PARTNER) => {
    const [, free, held] = await c.read<[string, bigint, bigint]>(Local!, local, "partners", [who]);
    return { free, held };
  };
  const wait = (s: number) => c.setTime(c.time() + s);
  return { c, usd, local, domain, fund, order, keyOf, sign, received, call, reserve, bal, partner, wait };
}
const no = (r: CallResult, why: string) => {
  assert.equal(r.ok, false, `should be refused: ${why}`);
  assert.equal(r.error, why);
};

test("a customer pays the partner, the partner confirms: the shop gets 99%, Recievr 1%, and our server reads it like any payment", async () => {
  for (const usdt of [false, true]) {
    const w = await world(usdt);
    const { o, key } = await w.reserve();
    assert.equal(await w.c.read(Local!, w.local, "orderKey", [o]), key, "our hash matches the contract's");
    assert.deepEqual(await w.partner(), { free: $(895), held: $(105) });
    const r = await w.call("confirm", [key, await w.received(key)], STRANGER);
    assert.ok(r.ok, r.error);
    assert.equal(await w.bal(SHOP), $(99));
    assert.deepEqual(await w.partner(), { free: $(900), held: 0n }, "the penalty set aside comes back");
    const log = r.logs.find((l) => l.topics[0] === PAID_TOPIC)!;
    const H = `0x${"ab".repeat(32)}`;
    const p = parsePaidLog("arbitrum", { ...log, blockNumber: "0x10", blockHash: H, transactionHash: H, logIndex: "0x2" }, 0x30, H, true)!;
    assert.deepEqual([p.ref, p.merchantAmount, p.feeAmount, p.emitter.toLowerCase()], [o.ref, $(99), $(1), w.local.toLowerCase()]);
    await w.c.must(Local!, w.local, "sweepFees", [], STRANGER);
    assert.equal(await w.bal(TREASURY), $(1));
    no(await w.call("sweepFees", [], STRANGER), "no fees");
  }
});

test("nobody paid: once the time and the grace are over, the partner's dollars are free again", async () => {
  const w = await world();
  const { key } = await w.reserve();
  no(await w.call("release", [key], PARTNER), "still time to pay");
  w.wait(25 * MIN);
  no(await w.call("release", [key], PARTNER), "still time to pay");
  w.wait(1);
  no(await w.call("mark", [key], DESK), "too late");
  assert.ok((await w.call("release", [key], STRANGER)).ok);
  assert.deepEqual(await w.partner(), { free: $(1000), held: 0n });
  no(await w.call("confirm", [key, await w.received(key)], STRANGER), "not open");
  no(await w.call("release", [key], STRANGER), "not open");
});

test("a partner who denies a real transfer loses the order and the penalty to the shop", async () => {
  const w = await world();
  const { key } = await w.reserve();
  assert.ok((await w.call("mark", [key], DESK)).ok);
  w.wait(2 * 3600);
  no(await w.call("release", [key], PARTNER), "waiting for a decision");
  assert.ok((await w.call("resolve", [key, true], RESOLVER)).ok);
  assert.equal(await w.bal(SHOP), $(104), "99 plus the 5 set aside");
  assert.deepEqual(await w.partner(), { free: $(895), held: 0n });
});

test("a customer who lies about paying gets nothing for it", async () => {
  const w = await world();
  const { key } = await w.reserve();
  await w.call("mark", [key], DESK);
  no(await w.call("resolve", [key, false], RESOLVER), "the partner can still answer");
  w.wait(31 * MIN);
  assert.ok((await w.call("resolve", [key, false], RESOLVER)).ok);
  assert.equal(await w.bal(SHOP), 0n);
  assert.deepEqual(await w.partner(), { free: $(1000), held: 0n });
});

test("if Recievr and the resolver both disappear, money still isn't stuck", async () => {
  const w = await world();
  const { key } = await w.reserve();
  await w.call("mark", [key], DESK);
  w.wait(30 * 86_400);
  no(await w.call("release", [key], STRANGER), "waiting for a decision");
  w.wait(1);
  assert.ok((await w.call("release", [key], STRANGER)).ok);
  assert.ok((await w.call("withdraw", [$(1000)], PARTNER)).ok);
  assert.equal(await w.bal(PARTNER), $(1000));
});

test("PEN: stolen desk key: it can't open, pay, decide or take anything", async () => {
  const w = await world();
  const o = w.order({ merchant: STRANGER });
  no(await w.call("reserve", [o, `0x${"11".repeat(65)}`], DESK), "not signed by the partner");
  no(await w.call("reserve", [o, await w.sign(o, signer2)], DESK), "not signed by the partner");
  const { key } = await w.reserve();
  no(await w.call("confirm", [key, await w.received(key, signer2)], DESK), "not signed by the partner");
  no(await w.call("confirm", [key, "0x"], DESK), "not signed by the partner");
  no(await w.call("resolve", [key, true], DESK), "resolver only");
  no(await w.call("setDesk", [STRANGER], DESK), "resolver only");
  no(await w.call("withdraw", [1n], DESK), "not free");
  assert.ok((await w.call("setDesk", [STRANGER], RESOLVER)).ok, "and it can be replaced");
  no(await w.call("mark", [key], DESK), "desk only");
});

test("PEN: stolen resolver key: it can't touch an order that isn't marked, or send money anywhere new", async () => {
  const w = await world();
  const { key } = await w.reserve();
  no(await w.call("resolve", [key, true], RESOLVER), "not in dispute");
  no(await w.call("mark", [key], RESOLVER), "desk only");
  no(await w.call("setDesk", [RESOLVER], RESOLVER), "desk can't decide");
  no(await w.call("withdraw", [1n], RESOLVER), "not free");
});

test("PEN: a stolen working key takes no more than the limits the partner set, and can be shut off", async () => {
  const w = await world();
  const steal = async (amount: bigint) => {
    const o = w.order({ merchant: STRANGER, amount });
    return w.call("reserve", [o, await w.sign(o)], STRANGER);
  };
  no(await steal($(501)), "over the order limit");
  assert.ok((await steal($(500))).ok);
  no(await steal($(301)), "over the day's limit");
  assert.ok((await steal($(300))).ok);
  no(await steal($(1)), "over the day's limit");
  await w.c.must(Local!, w.local, "setSigner", [addr(0), $(500), $(800)], PARTNER);
  w.wait(86_400);
  no(await steal($(1)), "not signed by the partner");
});

test("PEN: signatures: not reused, not changed, not from another contract or an old key", async () => {
  const w = await world();
  const { o, key } = await w.reserve();
  no(await w.call("reserve", [o, await w.sign(o)], STRANGER), "already used");
  await w.call("confirm", [key, await w.received(key)], STRANGER);
  no(await w.call("reserve", [o, await w.sign(o)], STRANGER), "already used");
  const o2 = w.order();
  const sig = await w.sign(o2);
  for (const change of [{ merchant: STRANGER }, { amount: $(200) }, { payBy: o2.payBy + 1n }, { ref: keccak256("0x99") }, { terms: keccak256("0x98") }]) no(await w.call("reserve", [{ ...o2, ...change }, sig], STRANGER), "not signed by the partner");
  no(await w.call("reserve", [{ ...o2, partner: OTHER }, sig], STRANGER), "not signed by the partner");
  // The other valid form of the same signature.
  const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const flipped = `0x${sig.slice(2, 66)}${(N - BigInt(`0x${sig.slice(66, 130)}`)).toString(16).padStart(64, "0")}${sig.slice(130) === "1b" ? "1c" : "1b"}` as const;
  no(await w.call("reserve", [o2, flipped], STRANGER), "not signed by the partner");
  const elsewhere = await signer.signTypedData({ domain: { ...w.domain, verifyingContract: STRANGER }, types, primaryType: "Order", message: o2 });
  no(await w.call("reserve", [o2, elsewhere], STRANGER), "not signed by the partner");
  const otherChain = await signer.signTypedData({ domain: { ...w.domain, chainId: 10 }, types, primaryType: "Order", message: o2 });
  no(await w.call("reserve", [o2, otherChain], STRANGER), "not signed by the partner");
  await w.c.must(Local!, w.local, "setSigner", [signer2.address, $(500), $(800)], PARTNER);
  no(await w.call("reserve", [o2, sig], STRANGER), "not signed by the partner");
});

test("PEN: a partner can't withdraw what an order holds, promise the same dollars twice, or pay themselves", async () => {
  const w = await world();
  await w.c.must(Local!, w.local, "setSigner", [signer.address, $(5000), $(5000)], PARTNER);
  const { key } = await w.reserve({ amount: $(900) });
  no(await w.call("withdraw", [$(56)], PARTNER), "not free");
  const o = w.order({ amount: $(100) });
  no(await w.call("reserve", [o, await w.sign(o)], STRANGER), "not enough free");
  for (const [merchant] of [[PARTNER], [w.local], [w.usd], [addr(0)]] as const) {
    const bad = w.order({ merchant: merchant as `0x${string}`, amount: $(1) });
    no(await w.call("reserve", [bad, await w.sign(bad)], STRANGER), "bad merchant");
  }
  for (const payBy of [BigInt(w.c.time()), BigInt(w.c.time() + 3601)]) {
    const bad = w.order({ payBy, amount: $(1) });
    no(await w.call("reserve", [bad, await w.sign(bad)], STRANGER), "bad time to pay");
  }
  no(await w.call("setSigner", [PARTNER, 1n, 1n], PARTNER), "use a separate key");
  // Losing the working key never strands an honest partner or a paying customer.
  await w.c.must(Local!, w.local, "setSigner", [addr(0), 0n, 0n], PARTNER);
  assert.ok((await w.call("confirm", [key, "0x"], PARTNER)).ok);
  assert.equal(await w.bal(SHOP), $(891));
});

test("PEN: a coin that calls back in can't take money out twice", async () => {
  const c = await Chain.start();
  const evil = await c.deploy(ReentrantToken!);
  const local = await c.deploy(Local!, [evil, TREASURY, DESK, RESOLVER]);
  await c.must(ReentrantToken!, evil, "mint", [evil, 100n], STRANGER);
  await c.must(ReentrantToken!, evil, "mint", [local, 500n], STRANGER);
  await c.must(ReentrantToken!, evil, "depositInto", [local, 100n], STRANGER);
  await c.must(ReentrantToken!, evil, "arm", [local], STRANGER);
  await c.must(ReentrantToken!, evil, "withdrawFrom", [local, 50n], STRANGER);
  assert.equal(await c.read(ReentrantToken!, evil, "failed"), true);
  assert.equal(await c.read(ReentrantToken!, evil, "balanceOf", [evil]), 50n);
});

test("an 18-decimal dollar coin works at ordinary order sizes", async () => {
  const w = await world();
  const E = 10n ** 18n;
  await w.fund(OTHER, 100_000n * E);
  await w.c.must(Local!, w.local, "setSigner", [signer2.address, 50_000n * E, 90_000n * E], OTHER);
  const o = w.order({ partner: OTHER, amount: 20_000n * E });
  const r = await w.call("reserve", [o, await w.sign(o, signer2)], STRANGER);
  assert.ok(r.ok, r.error);
});

test("thousands of random actions in any order: every dollar is always accounted for, and paid out once at most", async () => {
  const w = await world();
  await w.fund(OTHER, $(1000));
  await w.c.must(Local!, w.local, "setSigner", [signer2.address, $(400), $(100_000)], OTHER);
  await w.c.must(Local!, w.local, "setSigner", [signer.address, $(400), $(100_000)], PARTNER);
  let seed = 20261231;
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 8) % n;
  const orders: { key: `0x${string}`; by: typeof signer; amount: bigint }[] = [];
  const paid = new Set<string>();
  const marked: typeof orders = [];
  const done: Record<string, number> = {};
  for (let i = 0; i < 2500; i++) {
    const mine = rnd(2) === 0;
    const [who, by] = mine ? [PARTNER, signer] : [OTHER, signer2];
    // Mostly recent orders, and disputes from the marked ones, so every path is really walked.
    const recent = orders.slice(-8);
    let pick = recent[rnd(Math.max(1, recent.length))];
    const from = [DESK, RESOLVER, PARTNER, OTHER, STRANGER][rnd(5)]!;
    const act = rnd(8);
    if (act === 5 && marked.length) pick = marked[rnd(marked.length)];
    let r: CallResult | undefined;
    if (act <= 1) {
      const o = w.order({ partner: who, amount: BigInt(1 + rnd(300_000_000)), payBy: BigInt(w.c.time() + 60 + rnd(3500)) });
      r = await w.call("reserve", [o, await w.sign(o, by)], from);
      if (r.ok) orders.push({ key: w.keyOf(o), by, amount: o.amount });
    } else if (act === 2 && pick) r = await w.call("confirm", [pick.key, await w.received(pick.key, rnd(5) ? pick.by : signer)], from);
    else if (act === 3 && pick) r = await w.call("mark", [pick.key], rnd(4) ? DESK : from);
    else if (act === 4 && pick) r = await w.call("release", [pick.key], from);
    else if (act === 5 && pick) r = await w.call("resolve", [pick.key, rnd(2) === 0], rnd(3) ? RESOLVER : from);
    else if (act === 6) r = await w.call("withdraw", [BigInt(1 + rnd(50_000_000))], who);
    else w.wait(rnd(1800));
    if (r?.ok) {
      done[act] = (done[act] ?? 0) + 1;
      if (act === 3) marked.push(pick!);
      if (act === 5) marked.splice(marked.indexOf(pick!), 1);
      for (const e of events(Local!, r.logs)) if (e.eventName === "Paid") {
        assert.ok(!paid.has(pick!.key), "paid twice");
        paid.add(pick!.key);
      }
      if (act === 6 && rnd(2)) {
        const b = await w.bal(who);
        await w.c.must(Token!, w.usd, "approve", [w.local, b], who);
        await w.c.must(Local!, w.local, "deposit", [b], who);
      }
    }
    if (r?.ok) {
      const [a, b] = [await w.partner(PARTNER), await w.partner(OTHER)];
      const fees = await w.c.read<bigint>(Local!, w.local, "fees");
      assert.equal(await w.bal(w.local), a.free + a.held + b.free + b.held + fees, `step ${i}`);
    }
  }
  assert.ok(paid.size > 20 && [1, 2, 3, 4, 5, 6].every((k) => (done[k] ?? 0) > 3), JSON.stringify(done));
});
