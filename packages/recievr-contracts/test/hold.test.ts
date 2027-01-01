/**
 * Protected payments on a local chain: the customer's money goes to the business they named, or back to them. Each test
 * named PEN tries to send it somewhere else, twice, early, or never.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { encodeAbiParameters, keccak256, toHex } from "viem";
import { Chain, addr, events, type Art, type CallResult } from "./evm.js";

const { RecievrHold: Hold } = JSON.parse(readFileSync(new URL("../src/artifacts.json", import.meta.url), "utf8")) as Record<string, Art>;
const { MockToken: Token, CutToken, BackToken } = JSON.parse(readFileSync(new URL("./mocks.json", import.meta.url), "utf8")) as Record<string, Art>;
const [TREASURY, DESK, RESOLVER, BUYER, SHOP, STRANGER] = [0x7e, 0xde, 0x5e, 0xb0, 0x3e, 0x66].map(addr) as [`0x${string}`, `0x${string}`, `0x${string}`, `0x${string}`, `0x${string}`, `0x${string}`];
const $ = (n: number) => BigInt(Math.round(n * 1e6));
const DAY = 86_400;
const no = (r: CallResult, why: string) => assert.deepEqual([r.ok, r.error], [false, why]);

async function world(coin: Art = Token!, args: unknown[] = [false]) {
  const c = await Chain.start();
  const usd = await c.deploy(coin, args);
  const hold = await c.deploy(Hold!, [usd, TREASURY, DESK, RESOLVER]);
  let n = 0;
  const rich = async (who: string, v: bigint) => {
    await c.must(coin, usd, "mint", [who, v], who);
    await c.must(coin, usd, "approve", [hold, 2n ** 200n], who);
  };
  await rich(BUYER, $(10_000));
  const call = (fn: string, a: unknown[], from: string) => c.send(Hold!, hold, fn, a, from);
  const ok = async (fn: string, a: unknown[], from: string) => {
    const r = await call(fn, a, from);
    assert.ok(r.ok, `${fn}: ${r.error}`);
    return r;
  };
  const key = (ref: `0x${string}`, who: `0x${string}` = BUYER) => keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [who, ref]));
  const pay = async (amount = $(100), merchant: string = SHOP) => {
    const ref = keccak256(toHex(++n));
    await ok("pay", [ref, merchant, amount, BigInt(c.time() + 5 * DAY), BigInt(3 * DAY)], BUYER);
    return key(ref);
  };
  const bal = (who: string) => c.read<bigint>(coin, usd, "balanceOf", [who]);
  const wait = (s: number) => c.setTime(c.time() + s);
  return { c, usd, hold, call, ok, key, pay, bal, wait, rich };
}

test("it arrived: the customer says so and the business is paid at once, less 1%", async () => {
  for (const usdt of [false, true]) {
    const w = await world(Token!, [usdt]);
    const k = await w.pay();
    assert.equal(await w.bal(SHOP), 0n);
    await w.ok("markSent", [k], SHOP);
    const r = await w.ok("accept", [k], BUYER);
    assert.equal(await w.bal(SHOP), $(99));
    const s = events(Hold!, r.logs).find((e) => e.eventName === "Settled")!.args;
    assert.deepEqual([s.merchantAmount, s.feeAmount, s.returned], [$(99), $(1), 0n]);
    await w.ok("sweepFees", [], STRANGER);
    assert.equal(await w.bal(TREASURY), $(1));
    assert.equal(await w.bal(w.hold), 0n);
  }
});

test("never sent: the customer gets every cent back, and a late 'sent' changes nothing", async () => {
  const w = await world();
  const k = await w.pay();
  no(await w.call("release", [k], BUYER), "still time to send");
  w.wait(5 * DAY + 1);
  no(await w.call("markSent", [k], SHOP), "too late");
  await w.ok("release", [k], STRANGER);
  assert.equal(await w.bal(BUYER), $(10_000));
});

test("sent and no word from the customer: the business is paid when their time is up", async () => {
  const w = await world();
  const k = await w.pay();
  await w.ok("markSent", [k], DESK);
  w.wait(3 * DAY);
  no(await w.call("release", [k], SHOP), "still time to object");
  w.wait(1);
  no(await w.call("dispute", [k], BUYER), "too late");
  await w.ok("release", [k], STRANGER);
  assert.equal(await w.bal(SHOP), $(99));
});

test("a dispute: the two settle it, or the resolver splits it, with the fee only on the business's share", async () => {
  const w = await world();
  const open = async () => {
    const k = await w.pay();
    no(await w.call("dispute", [k], BUYER), "not sent yet");
    await w.ok("markSent", [k], SHOP);
    await w.ok("dispute", [k], BUYER);
    return k;
  };
  const a = await open();
  w.wait(30 * DAY);
  no(await w.call("release", [a], SHOP), "waiting for a decision");
  no(await w.call("resolve", [a, $(100) + 1n], RESOLVER), "more than was paid");
  await w.ok("resolve", [a, $(60)], RESOLVER);
  assert.deepEqual([await w.bal(SHOP), await w.bal(BUYER), await w.bal(w.hold)], [$(59.4), $(9_940), $(0.6)]);
  const b = await open();
  no(await w.call("resolve", [b, 0n], RESOLVER), "they can still settle it");
  await w.ok("giveBack", [b], SHOP);
  assert.equal(await w.bal(BUYER), $(9_940));
  await w.ok("accept", [await open()], BUYER);
  assert.equal(await w.bal(SHOP), $(158.4));
});

test("if Recievr disappears, no money is stuck", async () => {
  const w = await world();
  const [held, disputed] = [await w.pay(), await w.pay()];
  await w.ok("markSent", [disputed], SHOP);
  await w.ok("dispute", [disputed], BUYER);
  w.wait(60 * DAY + 1);
  await w.ok("release", [held], STRANGER);
  await w.ok("release", [disputed], STRANGER);
  assert.equal(await w.bal(BUYER), $(10_000));
});

test("PEN: nobody can act for someone else, whichever key they stole", async () => {
  const w = await world();
  const k = await w.pay();
  for (const who of [STRANGER, SHOP, DESK, RESOLVER]) no(await w.call("accept", [k], who), "not yours");
  for (const who of [STRANGER, BUYER, DESK, RESOLVER]) no(await w.call("giveBack", [k], who), "not yours");
  for (const who of [STRANGER, BUYER, RESOLVER]) no(await w.call("markSent", [k], who), "not yours");
  await w.ok("markSent", [k], SHOP);
  for (const who of [STRANGER, SHOP, DESK, RESOLVER]) no(await w.call("dispute", [k], who), "not yours");
  no(await w.call("resolve", [k, 0n], RESOLVER), "not in dispute");
  await w.ok("dispute", [k], BUYER);
  w.wait(2 * DAY);
  for (const who of [STRANGER, SHOP, BUYER, DESK]) no(await w.call("resolve", [k, 0n], who), "resolver only");
  for (const who of [STRANGER, DESK]) no(await w.call("setDesk", [who], who), "resolver only");
  no(await w.call("setDesk", [RESOLVER], RESOLVER), "desk can't decide");
});

test("PEN: a stolen desk key that says everything was sent takes nothing: customers still have their time to object", async () => {
  const w = await world();
  const k = await w.pay();
  await w.ok("markSent", [k], DESK);
  no(await w.call("release", [k], DESK), "still time to object");
  await w.ok("setDesk", [STRANGER], RESOLVER);
  no(await w.call("markSent", [await w.pay()], DESK), "not yours");
  await w.ok("dispute", [k], BUYER);
  w.wait(2 * DAY);
  await w.ok("resolve", [k, 0n], RESOLVER);
  assert.equal(await w.bal(BUYER), $(9_900));
});

test("PEN: settled once is settled for good, and a made-up payment has nothing in it", async () => {
  const w = await world();
  const k = await w.pay();
  await w.pay(); // someone else's money is there to be taken
  await w.ok("accept", [k], BUYER);
  no(await w.call("accept", [k], BUYER), "not open");
  no(await w.call("giveBack", [k], SHOP), "not open");
  no(await w.call("release", [k], STRANGER), "not open");
  const none = keccak256("0x77");
  no(await w.call("release", [none], STRANGER), "not open");
  no(await w.call("accept", [none], STRANGER), "not yours");
  // The empty record's payer and merchant are the zero address; even that can't settle it.
  no(await w.call("accept", [none], addr(0)), "not open");
  no(await w.call("giveBack", [none], addr(0)), "not open");
  assert.equal(await w.bal(w.hold), $(101));
});

test("PEN: paying first with someone else's reference doesn't block them, and terms can't be stretched", async () => {
  const w = await world();
  const ref = keccak256("0x01");
  await w.rich(STRANGER, $(1));
  const at = (d: number) => BigInt(w.c.time() + d);
  await w.ok("pay", [ref, SHOP, 1n, at(DAY), BigInt(DAY)], STRANGER);
  await w.ok("pay", [ref, SHOP, $(50), at(DAY), BigInt(DAY)], BUYER);
  no(await w.call("pay", [ref, SHOP, $(50), at(DAY), BigInt(DAY)], BUYER), "already paid");
  const r2 = keccak256("0x02");
  for (const [m, a, s, ck, why] of [
    [BUYER, $(1), at(DAY), BigInt(DAY), "bad merchant"],
    [w.hold, $(1), at(DAY), BigInt(DAY), "bad merchant"],
    [w.usd, $(1), at(DAY), BigInt(DAY), "bad merchant"],
    [addr(0), $(1), at(DAY), BigInt(DAY), "bad merchant"],
    [SHOP, 0n, at(DAY), BigInt(DAY), "bad amount"],
    [SHOP, 2n ** 128n, at(DAY), BigInt(DAY), "bad amount"],
    [SHOP, $(1), at(0), BigInt(DAY), "bad time to send"],
    [SHOP, $(1), 2n ** 64n + at(DAY), BigInt(DAY), "bad time to send"],
    [SHOP, $(1), at(61 * DAY), BigInt(DAY), "bad time to send"],
    [SHOP, $(1), at(DAY), BigInt(DAY - 1), "bad time to check"],
    [SHOP, $(1), at(DAY), BigInt(31 * DAY), "bad time to check"],
  ] as const) no(await w.call("pay", [r2, m, a, s, ck], BUYER), why);
});

test("PEN: a coin that keeps a cut is refused, and one that calls back in can't be paid out twice", async () => {
  const cut = await world(CutToken!, []);
  no(await cut.call("pay", [keccak256("0x01"), SHOP, $(10), BigInt(cut.c.time() + DAY), BigInt(DAY)], BUYER), "amount didn't arrive");
  const w = await world(BackToken!, []);
  const [k, other] = [await w.pay(), await w.pay()];
  w.wait(6 * DAY);
  await w.c.must(BackToken!, w.usd, "arm", [w.hold, other], STRANGER);
  await w.ok("release", [k], STRANGER);
  assert.equal(await w.c.read(BackToken!, w.usd, "blocked"), true, "the second payout from inside the first was refused");
  assert.equal(await w.bal(w.hold), $(100));
});

test("thousands of random actions: the contract always holds exactly what's open plus its fees", async () => {
  const w = await world();
  await w.rich(BUYER, $(10_000_000));
  let seed = 20270101;
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 8) % n;
  const open = new Map<string, bigint>();
  const all: `0x${string}`[] = [];
  const settled = new Set<string>();
  const done: Record<string, number> = {};
  for (let i = 0; i < 3000; i++) {
    const act = ["pay", "pay", "markSent", "markSent", "accept", "giveBack", "dispute", "dispute", "release", "resolve", "wait"][rnd(11)]!;
    if (act === "wait") {
      w.wait(rnd(DAY));
      continue;
    }
    if (act === "pay") {
      const amount = BigInt(1 + rnd(900_000_000));
      const k = await w.pay(amount);
      open.set(k, amount);
      all.push(k);
    } else if (all.length) {
      const k = rnd(6) && open.size ? ([...open.keys()][rnd(open.size)] as `0x${string}`) : all[rnd(all.length)]!;
      const right = { markSent: [SHOP, DESK][rnd(2)]!, accept: BUYER, giveBack: SHOP, dispute: BUYER, release: STRANGER, resolve: RESOLVER }[act]!;
      const from = rnd(5) ? right : [BUYER, SHOP, DESK, RESOLVER, STRANGER][rnd(5)]!;
      const r = await w.call(act, act === "resolve" ? [k, BigInt(rnd(Number(open.get(k) ?? 1n) + 1))] : [k], from);
      if (r.ok) done[act] = (done[act] ?? 0) + 1;
      for (const e of r.ok ? events(Hold!, r.logs) : []) {
        if (e.eventName !== "Settled") continue;
        assert.ok(!settled.has(k), "settled twice");
        const a = e.args as { merchantAmount: bigint; feeAmount: bigint; returned: bigint };
        assert.equal(a.merchantAmount + a.feeAmount + a.returned, open.get(k));
        settled.add(k);
        open.delete(k);
      }
    }
    const fees = await w.c.read<bigint>(Hold!, w.hold, "fees");
    assert.equal(await w.bal(w.hold), [...open.values()].reduce((x, y) => x + y, 0n) + fees, `step ${i}`);
  }
  assert.ok(["markSent", "accept", "giveBack", "dispute", "release", "resolve"].every((k) => (done[k] ?? 0) > 5), JSON.stringify(done));
});
