import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BoundedMap,
  FailureGuard,
  FallbackFailureStore,
  GUESSABLE_CODE_RULE,
  MemoryFailureStore,
  SIGN_IN_RULES,
  clientKeys,
  failureWait,
  recordFailure,
  type FailureState,
  type FailureStore,
} from "../src/index.js";

test("a full limiter map forgets the oldest entry instead of clearing everything", () => {
  const m = new BoundedMap<string, number>(3);
  m.set("a", 1).set("b", 2).set("c", 3);
  m.get("a"); // a is now the most recent
  m.set("d", 4);
  assert.equal(m.size, 3);
  assert.equal(m.get("b"), undefined, "least recently used goes");
  assert.equal(m.get("a"), 1, "recently used stays");
  for (let i = 0; i < 10_000; i++) m.set(`flood${i}`, i);
  assert.equal(m.size, 3, "a flood can't grow it");
  assert.throws(() => new BoundedMap(0), RangeError);
});

test("IPv4 counts per address, however it is written", () => {
  assert.deepEqual(clientKeys("203.0.113.9"), [{ scope: "ip", key: "4:203.0.113.9" }]);
  assert.deepEqual(clientKeys("::ffff:203.0.113.9"), [{ scope: "ip", key: "4:203.0.113.9" }]);
  assert.deepEqual(clientKeys("::FFFF:cb00:7109"), [{ scope: "ip", key: "4:203.0.113.9" }]);
});

test("IPv6 counts per /64, /56 and /48, so rotating inside a home line doesn't help", () => {
  const a = clientKeys("2001:db8:1234:5678:aaaa::1");
  const b = clientKeys("2001:0db8:1234:5678:ffff:ffff:ffff:ffff");
  assert.deepEqual(a, b);
  assert.deepEqual(a.map((k) => k.scope), ["v6/64", "v6/56", "v6/48"]);
  assert.equal(a[0]!.key, "6/64:20010db812345678");
  const neighbour = clientKeys("2001:db8:1234:5600::1");
  assert.notEqual(neighbour[0]!.key, a[0]!.key, "another /64");
  assert.equal(neighbour[1]!.key, a[1]!.key, "same /56");
  assert.equal(clientKeys("fe80::1%eth0")[0]!.key, "6/64:fe80000000000000");
  assert.equal(clientKeys("::")[0]!.key, "6/64:0000000000000000");
});

test("malformed addresses still get a key, and never one that collides with a real address", () => {
  for (const bad of ["", "not-an-ip", "1.2.3.999", "1::2::3", "12345::", "1:2:3:4:5:6:7:8:9"]) {
    const k = clientKeys(bad);
    assert.equal(k.length, 1);
    assert.match(k[0]!.key, /^\?:/);
  }
  assert.equal(clientKeys("x".repeat(500))[0]!.key.length, 66);
});

test("delays start after the free tries, double, cap, and are forgotten after quiet", () => {
  const rule = { free: 2, baseMs: 1000, maxMs: 8000, windowMs: 60_000 };
  let s: FailureState | undefined;
  const waits: number[] = [];
  for (let i = 0; i < 6; i++) {
    s = recordFailure(s, rule, 0);
    waits.push(failureWait(s, rule, 0));
  }
  assert.deepEqual(waits, [0, 1000, 2000, 4000, 8000, 8000]);
  assert.equal(failureWait(s, rule, 7999), 1);
  assert.equal(failureWait(s, rule, 8000), 0);
  assert.equal(failureWait(s, rule, 60_000), 0, "window passed");
  assert.equal(recordFailure(s, rule, 60_000).count, 1, "counting starts again");
  const huge = { count: 10_000, last: 0 };
  assert.equal(failureWait(huge, rule, 0), 8000, "no overflow");
  for (const r of [...Object.values(SIGN_IN_RULES), GUESSABLE_CODE_RULE]) assert.ok(r.windowMs > r.maxMs, "a capped delay never resets the count by itself");
});

test("one source is slowed; other sources and the account are untouched", async () => {
  let now = 0;
  const g = new FailureGuard(new MemoryFailureStore(), SIGN_IN_RULES, () => now);
  for (let i = 0; i < 5; i++) {
    assert.equal(await g.wait("198.51.100.7"), 0);
    await g.failed("198.51.100.7");
  }
  assert.equal(await g.wait("198.51.100.7"), 2000);
  assert.equal(await g.wait("198.51.100.8"), 0, "the next address is unaffected");
  now = 2000;
  assert.equal(await g.wait("198.51.100.7"), 0, "the delay passes on its own");
});

test("an IPv6 attacker can't escape by changing addresses inside a /64, and a /48 neighbourhood has more room", async () => {
  const g = new FailureGuard(new MemoryFailureStore(), SIGN_IN_RULES, () => 0);
  for (let i = 0; i < 5; i++) await g.failed(`2001:db8:1:1::${i.toString(16)}`);
  assert.ok((await g.wait("2001:db8:1:1::ffff")) > 0);
  assert.equal(await g.wait("2001:db8:1:2::1"), 0, "a different /64 in the same /48 still gets in");
  for (let n = 0; n < 80; n++) await g.failed(`2001:db8:2:${n.toString(16)}::1`);
  assert.ok((await g.wait("2001:db8:2:ffff::1")) > 0, "spraying across /64s trips the /48");
});

test("a success forgets the source and account but not the wider prefix", async () => {
  const store = new MemoryFailureStore();
  const g = new FailureGuard(store, SIGN_IN_RULES, () => 0);
  for (let i = 0; i < 3; i++) await g.failed("2001:db8:9:9::1", "a@example.com");
  await g.succeeded("2001:db8:9:9::1", "a@example.com");
  assert.equal(await store.get("src:6/64:20010db800090009"), undefined);
  assert.equal(await store.get("acct:a@example.com"), undefined);
  assert.equal((await store.get("src:6/48:20010db80009"))?.count, 3);
});

test("a guessable code is slowed per account across every address", async () => {
  const g = new FailureGuard(new MemoryFailureStore(), SIGN_IN_RULES, () => 0);
  for (let i = 0; i < GUESSABLE_CODE_RULE.free; i++) await g.failed(`192.0.2.${i}`, "owner@example.com");
  assert.ok((await g.wait("192.0.2.200", "owner@example.com")) >= GUESSABLE_CODE_RULE.baseMs);
  assert.equal(await g.wait("192.0.2.200"), 0, "steps without the guessable code are not slowed");
});

test("when the shared store is down, each server keeps limiting on what it saw itself", async () => {
  let down = false;
  const inner = new MemoryFailureStore();
  const shared: FailureStore = {
    get: (k) => (down ? Promise.reject(new Error("db down")) : inner.get(k)),
    fail: (k, r, n) => (down ? Promise.reject(new Error("db down")) : inner.fail(k, r, n)),
    clear: (k) => (down ? Promise.reject(new Error("db down")) : inner.clear(k)),
  };
  const errors: unknown[] = [];
  const serverA = new FailureGuard(new FallbackFailureStore(shared, new MemoryFailureStore(), (e) => errors.push(e)), SIGN_IN_RULES, () => 0);
  const serverB = new FailureGuard(new FallbackFailureStore(shared), SIGN_IN_RULES, () => 0);
  for (let i = 0; i < 3; i++) await serverA.failed("203.0.113.50");
  for (let i = 0; i < 3; i++) await serverB.failed("203.0.113.50");
  assert.ok((await serverA.wait("203.0.113.50")) > 0, "shared: both servers' failures count");
  down = true;
  for (let i = 0; i < 5; i++) await serverA.failed("203.0.113.51");
  assert.ok((await serverA.wait("203.0.113.51")) > 0, "never fails open");
  assert.ok(errors.length > 0, "the outage is reported");
});
