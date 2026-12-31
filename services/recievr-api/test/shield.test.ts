/**
 * The abuse shield (build plan M4): budgets, proof of work only when it's
 * owed, surge mode that spares known browsers, and the wiring in front of
 * sign-up, sign-in and recovery.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { AesGcmSealer } from "@recievr/engine";
import { Accounts, AccountStore } from "../src/accounts.js";
import { buildAppServer } from "../src/app-server.js";
import { pgliteClient } from "../src/runtime.js";
import { SHIELD, Shield, solveWork, zeroBits } from "../src/shield.js";
import { search } from "../../../apps/recievr-app/src/work.js";
import { harness } from "./harness.js";
import { SoftPasskey } from "./soft-passkey.js";

const ORIGIN = "https://app.pay.example.com";
const RP = "app.pay.example.com";
type Opts = { flow: string; options: Record<string, unknown> };
// Cheap work in the unit tests; the real numbers are checked on their own below.
const EASY = { ...SHIELD, baseBits: 8, maxBits: 12 };
const clock = () => {
  const c = { t: 1_800_000_000_000, now: () => c.t };
  return c;
};
const refused = (v: ReturnType<Shield["check"]>) => (v.ok ? null : v);

test("zero bits are counted from the first byte", () => {
  assert.equal(zeroBits(Buffer.from([0, 0, 0xff])), 16);
  assert.equal(zeroBits(Buffer.from([0, 0x10])), 11);
  assert.equal(zeroBits(Buffer.from([0x80])), 0);
  const c = "x";
  const a = solveWork(c, 10);
  assert.ok(zeroBits(createHash("sha256").update(`${c}:${a}`).digest()) >= 10);
});

test("the browser's solver finds exactly what the server checks, for any challenge length", () => {
  // Its own SHA-256 hashes the fixed start once; the end may fill one final block or spill into two.
  for (let len = 1; len < 160; len++) {
    const c = randomBytes(len).toString("base64url").slice(0, len);
    const bits = 6 + (len % 5);
    const want = Number(solveWork(c, bits));
    assert.equal(search(c, bits, 0, want + 1), want, `challenge of ${len} characters`);
  }
  const s = new Shield();
  for (let i = 0; i < 3; i++) s.failed("10.0.0.1");
  const a = refused(s.check("10.0.0.1", { knownDevice: false }))!;
  assert.ok(s.check("10.0.0.1", { knownDevice: false, work: `${a.challenge}:${search(a.challenge!, a.bits!, 0, 1e9)}` }).ok);
});

test("each network has a request budget; others are unaffected", () => {
  const c = clock();
  const s = new Shield(c.now);
  for (let i = 0; i < SHIELD.budget.burst; i++) assert.ok(s.admit("10.0.0.1").ok);
  const no = s.admit("10.0.0.1");
  assert.equal(no.ok, false);
  assert.equal(!no.ok && no.status, 429);
  assert.ok(!no.ok && (no.retryAfterMs ?? 0) > 0);
  assert.ok(s.admit("10.0.0.2").ok, "a different network has its own budget");
  // One IPv6 /64 is one network, however many addresses it rotates through.
  for (let i = 0; i < SHIELD.budget.burst; i++) s.admit(`2001:db8:1:1::${(i + 1).toString(16)}`);
  assert.equal(s.admit("2001:db8:1:1::ffff").ok, false);
  c.t += 10_000;
  assert.ok(s.admit("10.0.0.1").ok, "the budget refills");
});

test("no work until three failures, then it gets harder with each one, up to the cap", () => {
  const c = clock();
  const s = new Shield(c.now, randomBytes(32), EASY);
  assert.ok(s.check("10.0.0.1", { knownDevice: false }).ok);
  s.failed("10.0.0.1");
  s.failed("10.0.0.1");
  assert.ok(s.check("10.0.0.1", { knownDevice: false }).ok, "two mistakes cost nothing");
  s.failed("10.0.0.1");
  assert.equal(s.owed("10.0.0.1", false), 8);
  s.failed("10.0.0.1");
  assert.equal(s.owed("10.0.0.1", false), 10);
  for (let i = 0; i < 10; i++) s.failed("10.0.0.1");
  assert.equal(s.owed("10.0.0.1", false), 12, "capped");
  assert.equal(SHIELD.maxBits, 20, "about a second in a desktop browser, a few on a slow phone");
  assert.equal(s.owed("10.0.0.1", true), 12, "a known device doesn't skip work it owes for its own failures");
  assert.equal(s.owed("10.0.0.2", false), 0, "other networks owe nothing");
  c.t += 61 * 60_000;
  assert.equal(s.owed("10.0.0.1", false), 0, "failures fade after an hour");
  s.failed("10.0.0.3");
  s.failed("10.0.0.3");
  s.failed("10.0.0.3");
  s.succeeded("10.0.0.3");
  assert.equal(s.owed("10.0.0.3", false), 0, "a successful sign-in forgives them");
});

test("trying many different email addresses from one network costs work", () => {
  const c = clock();
  const s = new Shield(c.now, randomBytes(32), EASY);
  for (let i = 0; i < SHIELD.distinctEmails; i++) assert.ok(s.check("10.0.0.1", { knownDevice: true, email: `p${i}@x.example` }).ok);
  // The same addresses again, in any case, are not new.
  assert.ok(s.check("10.0.0.1", { knownDevice: true, email: "P0@X.EXAMPLE" }).ok);
  const no = refused(s.check("10.0.0.1", { knownDevice: true, email: "another@x.example" }));
  assert.equal(no?.status, 428);
  assert.equal(no?.bits, EASY.baseBits + 2);
  c.t += 61 * 60_000;
  assert.ok(s.check("10.0.0.1", { knownDevice: true, email: "later@x.example" }).ok, "the count resets after an hour");
});

test("a surge everywhere asks new browsers for work but lets known ones through", () => {
  const c = clock();
  const s = new Shield(c.now, randomBytes(32), EASY);
  // Failures spread over many networks, none failing three times itself.
  for (let i = 0; i < SHIELD.surgePerMinute; i++) s.failed(`10.1.${i >> 8}.${i & 255}`);
  assert.ok(s.surging());
  const no = refused(s.check("10.9.9.9", { knownDevice: false }));
  assert.equal(no?.status, 428);
  assert.equal(no?.bits, EASY.baseBits);
  const mark = s.deviceMark();
  assert.ok(s.knownDevice(mark));
  assert.ok(s.check("10.9.9.9", { knownDevice: s.knownDevice(mark) }).ok);
  c.t += 2 * 60_000 + 1;
  assert.ok(!s.surging(), "the surge ends when the failures stop");
  assert.ok(s.check("10.9.9.8", { knownDevice: false }).ok);
});

test("device marks are signed, expire, and are worthless to another server", () => {
  const c = clock();
  const s = new Shield(c.now);
  const mark = s.deviceMark();
  assert.ok(s.knownDevice(mark));
  const [exp, id, sig] = mark.split(".");
  assert.ok(!s.knownDevice(`${Number(exp) + 1}.${id}.${sig}`), "a longer life can't be written in");
  assert.ok(!s.knownDevice(`${exp}.${id}x.${sig}`));
  assert.ok(!s.knownDevice(undefined));
  assert.ok(!s.knownDevice("garbage"));
  assert.ok(!new Shield(c.now).knownDevice(mark));
  c.t += SHIELD.deviceMs + 1;
  assert.ok(!s.knownDevice(mark));
});

test("servers sharing the key accept each other's answers and marks; an answer is spent once at each", () => {
  const c = clock();
  const key = randomBytes(32);
  const [a, b] = [new Shield(c.now, key, EASY), new Shield(c.now, key, EASY)];
  for (const s of [a, b]) for (let i = 0; i < 3; i++) s.failed("10.0.0.1");
  const ask = refused(a.check("10.0.0.1", { knownDevice: false }))!;
  const work = `${ask.challenge}:${solveWork(ask.challenge!, ask.bits!)}`;
  assert.ok(b.check("10.0.0.1", { knownDevice: false, work }).ok, "answered at the next server");
  assert.equal(b.check("10.0.0.1", { knownDevice: false, work }).ok, false);
  assert.ok(b.knownDevice(a.deviceMark()));
  assert.ok(!new Shield(c.now, randomBytes(32), EASY).knownDevice(a.deviceMark()), "but not with another key");
});

test("a known-device mark that keeps failing stops counting, wherever it's used from", () => {
  const c = clock();
  const s = new Shield(c.now);
  const mark = s.deviceMark();
  const other = s.deviceMark();
  for (let i = 0; i < 3; i++) s.failed(`10.3.0.${i}`, mark);
  assert.ok(!s.knownDevice(mark), "copied to three machines, failing on each");
  assert.ok(s.knownDevice(other), "other browsers keep theirs");
  s.failed("10.3.1.1", "forged.mark.here");
  assert.ok(s.knownDevice(other));
});

test("work is checked: single use, the network it was given to, unexpired, hard enough", () => {
  const c = clock();
  const s = new Shield(c.now, randomBytes(32), EASY);
  const owe = (ip: string) => {
    for (let i = 0; i < 3; i++) s.failed(ip);
  };
  owe("10.0.0.1");
  owe("10.0.0.2");
  const ask = () => {
    const v = refused(s.check("10.0.0.1", { knownDevice: false }))!;
    assert.equal(v.status, 428, "a challenge, not the issuing limit");
    return v;
  };
  const a = ask();
  assert.equal(a.status, 428);
  const work = `${a.challenge}:${solveWork(a.challenge!, a.bits!)}`;
  assert.equal(s.check("10.0.0.2", { knownDevice: false, work }).ok, false, "not from another network");
  assert.ok(s.check("10.0.0.1", { knownDevice: false, work }).ok);
  assert.equal(s.check("10.0.0.1", { knownDevice: false, work }).ok, false, "not twice");

  // A wrong answer, a forged difficulty, a stale challenge, junk.
  const b = ask();
  let wrong = 0;
  while (zeroBits(createHash("sha256").update(`${b.challenge}:${wrong}`).digest()) >= b.bits!) wrong++;
  assert.equal(s.check("10.0.0.1", { knownDevice: false, work: `${b.challenge}:${wrong}` }).ok, false);
  const [exp, , nonce, sig] = b.challenge!.split(".");
  const easier = `${exp}.1.${nonce}.${sig}`;
  assert.equal(s.check("10.0.0.1", { knownDevice: false, work: `${easier}:${solveWork(easier, 1)}` }).ok, false, "the difficulty is signed");
  for (const junk of ["", ":", "a:b", "1.2.3.4:5", `${b.challenge}:`, `${b.challenge}:-1`, "x".repeat(500)]) assert.equal(s.check("10.0.0.1", { knownDevice: false, work: junk }).ok, false, junk);
  c.t += 60_000; // refused answers each cost a challenge from the issuing limit; let it refill
  const d = ask();
  const late = `${d.challenge}:${solveWork(d.challenge!, d.bits!)}`;
  c.t += SHIELD.challengeMs + 1;
  assert.equal(s.check("10.0.0.1", { knownDevice: false, work: late }).ok, false, "expired");

  // An answer made when less work was owed doesn't cover more.
  const e = ask();
  const cheap = `${e.challenge}:${solveWork(e.challenge!, e.bits!)}`;
  s.failed("10.0.0.1");
  assert.equal(s.check("10.0.0.1", { knownDevice: false, work: cheap }).ok, false);
});

test("challenges are handed out within their own limit", () => {
  const c = clock();
  const s = new Shield(c.now, randomBytes(32), EASY);
  for (let i = 0; i < 3; i++) s.failed("10.0.0.1");
  for (let i = 0; i < SHIELD.challenges.burst; i++) assert.equal(refused(s.check("10.0.0.1", { knownDevice: false }))?.status, 428);
  assert.equal(refused(s.check("10.0.0.1", { knownDevice: false }))?.status, 429);
});

test("memory stays bounded however many networks come and go", () => {
  const c = clock();
  const s = new Shield(c.now, randomBytes(32), { ...EASY, networks: 1000 });
  for (let i = 0; i < 3; i++) s.failed("10.0.0.1");
  for (let i = 0; i < 50_000; i++) s.admit(`10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`);
  const nets = (s as unknown as { nets: { size: number } }).nets;
  assert.ok(nets.size <= 1000, `holds ${nets.size}`);
});

test("the real difficulty is small for a browser and real work for a flood", () => {
  // 2^16 hashes on average at the base: a few hundred milliseconds in a browser,
  // and every request in a flood must pay it again.
  const s = new Shield();
  for (let i = 0; i < 3; i++) s.failed("10.0.0.1");
  const a = refused(s.check("10.0.0.1", { knownDevice: false }))!;
  assert.equal(a.bits, 16);
  const t = performance.now();
  const answer = solveWork(a.challenge!, a.bits!);
  const ms = performance.now() - t;
  assert.ok(s.check("10.0.0.1", { knownDevice: false, work: `${a.challenge}:${answer}` }).ok);
  console.log(`     16-bit work solved here in ${ms.toFixed(0)} ms after ${Number(answer) + 1} tries`);
});

async function server() {
  const h = await harness({ sandbox: true });
  const store = new AccountStore(pgliteClient(new PGlite()), new AesGcmSealer([["k1", randomBytes(32)]]), "pepper-".repeat(6));
  await store.migrate();
  const mail: { to: string[]; subject: string }[] = [];
  const accounts = new Accounts(store, { origin: ORIGIN, rpID: RP, rpName: "Recievr" }, { send: async (to, subject) => void mail.push({ to, subject }) });
  const shield = new Shield(Date.now, randomBytes(32), EASY);
  const app = buildAppServer({ publicUrl: "https://pay.example", engine: h.engine, payouts: h.payouts, accounts, shield });
  await app.ready();
  const post = (url: string, payload: unknown, ip = "10.0.0.1", headers: Record<string, string> = {}) =>
    app.inject({ method: "POST", url, payload: payload as object, remoteAddress: ip, headers: { origin: ORIGIN, "x-recievr-app": "1", ...headers } });
  const code = (email: string) => [...mail].reverse().find((m) => m.to.includes(email) && /code is \d{6}/.test(m.subject))?.subject.match(/\d{6}/)?.[0] ?? "";
  return { app, shield, post, code };
}

test("wired in: wrong codes earn a challenge, the answer gets through once, the passkey sign-in marks the browser", async () => {
  const { app, shield, post, code } = await server();
  try {
    const email = "ada@northwind.example";
    assert.equal((await post("/app/api/signup/start", { email })).statusCode, 200);
    for (let i = 0; i < 3; i++) assert.equal((await post("/app/api/signup/verify", { email, code: "000000" === code(email) ? "111111" : "000000" })).statusCode, 401);
    const ask = await post("/app/api/signup/verify", { email, code: code(email) });
    assert.equal(ask.statusCode, 428);
    const { error } = ask.json() as { error: { code: string; message: string; challenge: string; bits: number } };
    assert.equal(error.code, "CHALLENGE_REQUIRED");
    assert.doesNotMatch(error.message, /proof|hash|work|—/i, "plain words for the person");
    const work = `${error.challenge}:${solveWork(error.challenge, error.bits)}`;
    const v = await post("/app/api/signup/verify", { email, code: code(email) }, "10.0.0.1", { "x-recievr-work": work });
    assert.equal(v.statusCode, 200, v.body);
    assert.equal((await post("/app/api/signup/verify", { email, code: code(email) }, "10.0.0.1", { "x-recievr-work": work })).statusCode, 428, "the same answer twice");

    // Finish sign-up: the browser is marked as known.
    const { ticket } = v.json() as { ticket: string };
    const pk = new SoftPasskey(ORIGIN, RP);
    const o = await post("/app/api/signup/passkey/options", { ticket, orgName: "Northwind Audio" });
    const { flow, options } = o.json() as Opts;
    const f = await post("/app/api/signup/passkey/finish", { ticket, flow, response: pk.create(options), name: "Laptop" });
    assert.equal(f.statusCode, 201, f.body);
    const cookies = ([] as string[]).concat(f.headers["set-cookie"] as string[] | string);
    const device = cookies.find((x) => x.startsWith("__Host-recievr_device="));
    assert.ok(device, "a known-device mark");
    assert.match(device, /HttpOnly/);
    assert.match(device, /Secure/);
    assert.match(device, /SameSite=Strict/);
    const mark = device.split(";")[0] as string;

    // A surge: a new browser is asked for work, the known one signs in straight away.
    for (let i = 0; i < SHIELD.surgePerMinute; i++) shield.failed(`10.7.${i >> 8}.${i & 255}`);
    assert.equal((await post("/app/api/login/options", { email }, "10.0.0.50")).statusCode, 428);
    const lo = await post("/app/api/login/options", { email }, "10.0.0.50", { cookie: mark });
    assert.equal(lo.statusCode, 200, lo.body);
    const l = lo.json() as Opts;
    const lf = await post("/app/api/login/finish", { flow: l.flow, response: pk.get(l.options) }, "10.0.0.50", { cookie: mark });
    assert.equal(lf.statusCode, 200, lf.body);

    // Floods are turned away before the body is read.
    let limited = 0;
    for (let i = 0; i < 60; i++) if ((await post("/app/api/login/options", { email }, "10.0.0.99")).statusCode === 429) limited++;
    assert.ok(limited >= 25, `only ${limited} turned away`);
    // Routes that aren't guarded aren't touched.
    assert.notEqual((await post("/app/api/logout", {}, "10.0.0.99")).statusCode, 429);
  } finally {
    await app.close();
  }
});
