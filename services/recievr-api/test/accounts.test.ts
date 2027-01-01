/**
 * Merchant accounts, used and attacked: sign-up, sign-in, sessions, roles,
 * recovery and two people for big payouts, on real stores with real passkey
 * checks. The four "done when" cases of build plan M3 are marked PEN.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { AesGcmSealer } from "@recievr/engine";
import { Accounts, AccountStore, LIMITS, networkOf } from "../src/accounts.js";
import { MerchantAlerts } from "../src/merchant-alerts.js";
import { runBillingJob } from "../src/billing.js";
import { buildAppServer } from "../src/app-server.js";
import { pgliteClient } from "../src/runtime.js";
import { harness } from "./harness.js";
import { SoftPasskey } from "./soft-passkey.js";
import { PHOTO, PNG } from "../../../packages/recievr-engine/test/pictures.js";

const ORIGIN = "https://app.pay.example.com";
const RP = "app.pay.example.com";
const ADDR = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
const USDC_ARB = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
type Opts = { flow: string; options: Record<string, unknown> };
type Mail = { to: string[]; subject: string; text: string };
const cookieOf = (r: { headers: Record<string, unknown> }) => String(r.headers["set-cookie"]).split(";")[0] as string;

async function setup(mode: "test" | "live" = "test") {
  const h = await harness(mode === "live" ? { livemode: true } : { sandbox: true });
  const db = pgliteClient(new PGlite());
  const store = new AccountStore(db, new AesGcmSealer([["k1", randomBytes(32)]]), "pepper-".repeat(6));
  await store.migrate();
  let now = Date.now();
  const mail: Mail[] = [];
  const accounts = new Accounts(store, { origin: ORIGIN, rpID: RP, rpName: "Recievr" }, { send: async (to, subject, text) => void mail.push({ to, subject, text }) }, () => now, undefined, mode);
  const app = buildAppServer({ publicUrl: "https://pay.example", engine: h.engine, payouts: h.payouts, accounts });
  await app.ready();
  const post = (url: string, payload: unknown, cookie = "", ip = "10.0.0.1", headers: Record<string, string> = {}) =>
    app.inject({ method: "POST", url, payload: payload as object, remoteAddress: ip, headers: { origin: ORIGIN, "x-recievr-app": "1", cookie, ...headers } });
  const get = (url: string, cookie = "") => app.inject({ method: "GET", url, headers: { cookie } });
  const lastCode = (email: string) => {
    const m = [...mail].reverse().find((x) => x.to.includes(email) && /code is \d{6}/.test(x.subject));
    return m?.subject.match(/(\d{6})/)?.[1] ?? null;
  };

  /** Signs up through every step, the way the dashboard does. */
  const signup = async (email: string, ip = "10.0.0.1") => {
    assert.equal((await post("/app/api/signup/start", { email }, "", ip)).statusCode, 200);
    const code = lastCode(email);
    assert.ok(code, "a code was emailed");
    const v = await post("/app/api/signup/verify", { email, code }, "", ip);
    assert.equal(v.statusCode, 200, v.body);
    const { ticket } = v.json() as { ticket: string };
    const pk = new SoftPasskey(ORIGIN, RP);
    const o = await post("/app/api/signup/passkey/options", { ticket, orgName: "Northwind Audio" }, "", ip);
    assert.equal(o.statusCode, 200, o.body);
    const { flow, options } = o.json() as Opts;
    const f = await post("/app/api/signup/passkey/finish", { ticket, flow, response: pk.create(options), name: "Laptop" }, "", ip);
    assert.equal(f.statusCode, 201, f.body);
    const body = f.json() as { org: { id: string; mode: string }; recoveryCodes: string[] };
    return { pk, cookie: cookieOf(f), org: body.org.id, codes: body.recoveryCodes, body };
  };
  const login = async (pk: SoftPasskey, email: string, ip = "10.0.0.1") => {
    const o = await post("/app/api/login/options", { email }, "", ip);
    if (o.statusCode !== 200) return o;
    const { flow, options } = o.json() as Opts;
    return post("/app/api/login/finish", { flow, response: pk.get(options) }, "", ip);
  };
  const proof = async (cookie: string, pk: SoftPasskey) => {
    const o = await post("/app/api/step-up/options", {}, cookie);
    assert.equal(o.statusCode, 200, o.body);
    const { flow, options } = o.json() as Opts;
    const f = await post("/app/api/step-up/finish", { flow, response: pk.get(options) }, cookie);
    assert.equal(f.statusCode, 200, f.body);
    return (f.json() as { proof: string }).proof;
  };
  /** Someone joins an organisation as `role` through an invitation. */
  const join = async (owner: { cookie: string; pk: SoftPasskey; org: string }, email: string, role: string) => {
    const i = await post(`/app/api/orgs/${owner.org}/invites`, { email, role, proof: await proof(owner.cookie, owner.pk) }, owner.cookie);
    assert.equal(i.statusCode, 200, i.body);
    const link = [...mail].reverse().find((m) => m.to.includes(email) && m.subject.startsWith("You're invited"))?.text.match(/invite#(\S+)/)?.[1];
    assert.ok(link);
    const who = await signup(email, "10.0.9.9");
    const a = await post("/app/api/invites/accept", { token: link }, who.cookie);
    assert.equal(a.statusCode, 200, a.body);
    return who;
  };
  const newProject = async (owner: { cookie: string; pk: SoftPasskey; org: string }) => {
    const r = await post(`/app/api/orgs/${owner.org}/projects`, { name: "Northwind", domain: "northwind.example", webhookUrl: "https://northwind.example/hooks", allowedOrigins: ["https://northwind.example"], chain: "arbitrum", symbol: "USDC", address: ADDR, proof: await proof(owner.cookie, owner.pk) }, owner.cookie);
    assert.equal(r.statusCode, 201, r.body);
    return r.json() as { project: { id: string }; apiKey: string };
  };
  return { h, db, store, accounts, app, post, get, mail, lastCode, signup, login, proof, join, newProject, tick: (ms: number) => (now += ms) };
}

/* ---------- sign-up ---------- */

test("sign-up: email code, then a passkey; opens in test mode with an owner, ten recovery codes and a second-passkey prompt", async () => {
  const t = await setup();
  const s = await t.signup("ada@northwind.example");
  assert.match(s.cookie, /^__Host-recievr_app=/);
  assert.equal(s.body.org.mode, "test");
  assert.equal(s.codes.length, 10);
  assert.equal((s.body as unknown as { addSecondPasskey: boolean }).addSecondPasskey, true);
  const me = (await t.get("/app/api/me", s.cookie)).json();
  assert.equal(me.email, "ada@northwind.example");
  assert.deepEqual(me.orgs.map((o: { role: string; mode: string }) => [o.role, o.mode]), [["owner", "test"]]);
  assert.equal(me.addSecondPasskey, true);
});

test("sign-up: nothing is stored before the passkey, and the reply never says whether an address has an account", async () => {
  const t = await setup();
  await t.signup("ada@northwind.example");
  const mailBefore = t.mail.length;
  const taken = await t.post("/app/api/signup/start", { email: "ada@northwind.example" });
  const fresh = await t.post("/app/api/signup/start", { email: "bob@northwind.example" });
  assert.equal(taken.body, fresh.body, "same answer either way");
  // the existing account's inbox gets a notice, not a code
  const notice = t.mail.slice(mailBefore).find((m) => m.to.includes("ada@northwind.example"));
  assert.ok(notice && !/\d{6}/.test(notice.subject + notice.text));
  // bob verifies a code: still no account until a passkey is registered
  const v = await t.post("/app/api/signup/verify", { email: "bob@northwind.example", code: t.lastCode("bob@northwind.example") });
  assert.equal(v.statusCode, 200);
  assert.equal(await t.store.byEmail("bob@northwind.example"), null);
});

test("sign-up codes: five wrong tries end a code; a code lasts 10 minutes; codes are kept only as keyed hashes", async () => {
  const t = await setup();
  const email = "ada@northwind.example";
  await t.post("/app/api/signup/start", { email });
  const code = t.lastCode(email) as string;
  const wrong = code === "000000" ? "111111" : "000000";
  for (let i = 0; i < 5; i++) assert.equal((await t.post("/app/api/signup/verify", { email, code: wrong }, "", `10.0.3.${i}`)).statusCode, 401);
  t.tick(5 * 60_000); // past the slow-down for repeated failures, still inside the code's 10 minutes
  assert.equal((await t.post("/app/api/signup/verify", { email, code }, "", "10.0.3.9")).statusCode, 401, "the right code no longer works after five wrong ones");
  const rows = await t.db.query<{ v: string }>(`select v from recievr_app_kv`);
  assert.ok(rows.rows.every((r) => !r.v.includes(code)), "no code in the clear");
  await t.post("/app/api/signup/start", { email }, "", "10.0.4.1");
  const c2 = t.lastCode(email) as string;
  t.tick(LIMITS.codeMs + 1000);
  assert.equal((await t.post("/app/api/signup/verify", { email, code: c2 }, "", "10.0.4.2")).statusCode, 401, "expired");
});

test("sign-up limits: 3 codes an hour per address, 20 an hour per network, throwaway inboxes refused", async () => {
  const t = await setup();
  const codes = () => t.mail.filter((m) => /code is/.test(m.subject)).length;
  for (let i = 0; i < 5; i++) await t.post("/app/api/signup/start", { email: "ada@northwind.example" }, "", `10.1.0.${i}`);
  assert.equal(codes(), 3);
  const before = codes();
  for (let i = 0; i < 25; i++) await t.post("/app/api/signup/start", { email: `p${i}@northwind.example` }, "", "10.2.0.1");
  assert.equal(codes() - before, 20, "the network's 21st and later get no code");
  t.tick(61 * 60_000);
  await t.post("/app/api/signup/start", { email: "ada@northwind.example" }, "", "10.1.1.1");
  assert.equal(codes(), before + 21, "the hour starts over");
  const d = await t.post("/app/api/signup/start", { email: "x@mailinator.com" }, "", "10.3.0.1");
  assert.equal(d.statusCode, 400);
  assert.equal(networkOf("2001:db8:abcd:12ff:1::1"), networkOf("2001:db8:abcd:1200::9"), "IPv6 counted by /56");
});

/* ---------- PEN: an email code alone can't add a passkey ---------- */

test("PEN: an email code alone can't add a passkey to an account", async () => {
  const t = await setup();
  const victim = "ada@northwind.example";
  // The attacker controls the inbox and races the real sign-up: they get a ticket first.
  await t.post("/app/api/signup/start", { email: victim }, "", "203.0.113.5");
  const early = (await t.post("/app/api/signup/verify", { email: victim, code: t.lastCode(victim) }, "", "203.0.113.5")).json() as { ticket: string };
  const pending = (await t.post("/app/api/signup/passkey/options", { ticket: early.ticket }, "", "203.0.113.5")).json() as Opts;
  t.tick(61 * 60_000); // the code limit for the address resets
  await t.signup(victim);
  // 1. A ticket from before the account existed can't finish, or even start, adding a passkey.
  const evil = new SoftPasskey(ORIGIN, RP);
  const f = await t.post("/app/api/signup/passkey/finish", { ticket: early.ticket, flow: pending.flow, response: evil.create(pending.options) }, "", "203.0.113.5");
  assert.notEqual(f.statusCode, 201);
  assert.equal((await t.post("/app/api/signup/passkey/options", { ticket: early.ticket }, "", "203.0.113.5")).statusCode, 401);
  // 2. Asking for a sign-up code for the existing address sends no code at all.
  const before = t.mail.length;
  await t.post("/app/api/signup/start", { email: victim }, "", "203.0.113.6");
  assert.ok(t.mail.slice(before).every((m) => !/code is/.test(m.subject)));
  // 3. A recovery email code alone does nothing: the recovery code is needed too, and even then it only starts a 72-hour wait.
  await t.post("/app/api/recover/code", { email: victim }, "", "203.0.113.7");
  const r = await t.post("/app/api/recover/start", { email: victim, code: t.lastCode(victim), recoveryCode: "aaaa-bbbb-cccc-dddd" }, "", "203.0.113.7");
  assert.equal(r.statusCode, 401);
  // 4. Without a session, adding a passkey is refused.
  assert.equal((await t.post("/app/api/security/passkeys/options", {}, "", "203.0.113.8")).statusCode, 401);
  const acct = await t.store.byEmail(victim);
  assert.equal(acct?.passkeys.length, 1, "still only the owner's passkey");
  assert.ok(!acct?.passkeys.some((p) => p.id === evil.id));
});

/* ---------- sign-in and sessions ---------- */

test("sign-in: passkey only; a new network is emailed; a passkey from a look-alike site fails", async () => {
  const t = await setup();
  const s = await t.signup("ada@northwind.example");
  const same = await t.login(s.pk, "ada@northwind.example", "10.0.0.1");
  assert.equal(same.statusCode, 200);
  const before = t.mail.length;
  const away = await t.login(s.pk, "ada@northwind.example", "198.51.100.20");
  assert.equal(away.statusCode, 200);
  assert.ok(t.mail.slice(before).some((m) => m.subject === "New sign-in to your Recievr account"));
  const o = (await t.post("/app/api/login/options", { email: "ada@northwind.example" })).json() as Opts;
  assert.equal((await t.post("/app/api/login/finish", { flow: o.flow, response: s.pk.get(o.options, "https://app-pay-example.com") })).statusCode, 401);
  // unknown addresses get options that look the same
  const ghost = await t.post("/app/api/login/options", { email: "nobody@northwind.example" });
  assert.equal(ghost.statusCode, 200);
  assert.equal((ghost.json() as Opts).options.allowCredentials instanceof Array, true);
});

test("sessions: shared by every server, 30 idle minutes, 12 hours at most, sign out everywhere", async () => {
  const t = await setup();
  const s = await t.signup("ada@northwind.example");
  // A second server on the same database knows the session.
  const other = new Accounts(t.store, { origin: ORIGIN, rpID: RP, rpName: "Recievr" }, { send: async () => {} });
  assert.ok(await other.session(s.cookie.split("=")[1]));
  t.tick(29 * 60_000);
  assert.equal((await t.get("/app/api/me", s.cookie)).statusCode, 200);
  t.tick(31 * 60_000);
  assert.equal((await t.get("/app/api/me", s.cookie)).statusCode, 401, "idle too long");
  const a = cookieOf(await t.login(s.pk, "ada@northwind.example"));
  for (let i = 0; i < 25; i++) {
    t.tick(29 * 60_000);
    await t.get("/app/api/me", a);
  }
  assert.equal((await t.get("/app/api/me", a)).statusCode, 401, "12 hours at most");
  const b = cookieOf(await t.login(s.pk, "ada@northwind.example"));
  const c = cookieOf(await t.login(s.pk, "ada@northwind.example"));
  assert.equal((await t.post("/app/api/logout-everywhere", {}, b)).statusCode, 200);
  assert.equal((await t.get("/app/api/me", c)).statusCode, 401);
  assert.equal((await t.get("/app/api/me", b)).statusCode, 401);
});

test("changes need the dashboard's own origin and header", async () => {
  const t = await setup();
  const s = await t.signup("ada@northwind.example");
  const evil = await t.app.inject({ method: "POST", url: "/app/api/logout-everywhere", headers: { cookie: s.cookie, origin: "https://evil.example", "x-recievr-app": "1" } });
  assert.equal(evil.statusCode, 403);
  const bare = await t.app.inject({ method: "POST", url: "/app/api/logout-everywhere", headers: { cookie: s.cookie, origin: ORIGIN } });
  assert.equal(bare.statusCode, 403);
  assert.equal((await t.get("/app/api/me", s.cookie)).statusCode, 200);
});

/* ---------- roles ---------- */

test("PEN: a viewer can't create keys, change addresses or move money", async () => {
  const t = await setup();
  const owner = await t.signup("ada@northwind.example");
  const p = await t.newProject(owner);
  const viewer = await t.join(owner, "val@northwind.example", "viewer");
  const id = p.project.id;
  const tries: [string, Record<string, unknown>][] = [
    [`/app/api/orgs/${owner.org}/projects/${id}/restricted-keys`, { label: "shop", scopes: ["sessions:write"] }],
    [`/app/api/orgs/${owner.org}/projects/${id}/rotate-key`, {}],
    [`/app/api/orgs/${owner.org}/projects/${id}/settlement`, { address: ADDR }],
    [`/app/api/orgs/${owner.org}/projects/${id}/network-payouts`, { chains: ["base"], address: ADDR }],
    [`/app/api/orgs/${owner.org}/projects/${id}/network-payouts/remove`, { chain: "base" }],
    [`/app/api/orgs/${owner.org}/projects/${id}/coin-payout`, { chain: "bitcoin", address: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4" }],
    [`/app/api/orgs/${owner.org}/projects`, { name: "Mine", domain: "x.example", webhookUrl: "https://x.example/h", allowedOrigins: ["https://x.example"], chain: "arbitrum", symbol: "USDC", address: ADDR }],
    [`/app/api/orgs/${owner.org}/invites`, { email: "friend@northwind.example", role: "owner" }],
  ];
  for (const [url, body] of tries) {
    const r = await t.post(url, { ...body, proof: await t.proof(viewer.cookie, viewer.pk) }, viewer.cookie);
    assert.equal(r.statusCode, 403, `${url}: ${r.body}`);
  }
  // but can read
  assert.equal((await t.get(`/app/api/orgs/${owner.org}/projects/${id}`, viewer.cookie)).statusCode, 200);
  // a developer can make keys, with a passkey touch
  const dev = await t.join(owner, "dev@northwind.example", "developer");
  assert.equal((await t.post(`/app/api/orgs/${owner.org}/projects/${id}/restricted-keys`, { label: "shop", scopes: ["sessions:write"] }, dev.cookie)).statusCode, 400, "no proof, no key");
  assert.equal((await t.post(`/app/api/orgs/${owner.org}/projects/${id}/restricted-keys`, { label: "shop", scopes: ["sessions:write"], proof: await t.proof(dev.cookie, dev.pk) }, dev.cookie)).statusCode, 200);
});

test("roles: only an owner makes owners; the last owner stays; an invitation works only for its address", async () => {
  const t = await setup();
  const owner = await t.signup("ada@northwind.example");
  const admin = await t.join(owner, "max@northwind.example", "admin");
  assert.equal((await t.post(`/app/api/orgs/${owner.org}/invites`, { email: "eve@northwind.example", role: "owner", proof: await t.proof(admin.cookie, admin.pk) }, admin.cookie)).statusCode, 403);
  const me = (await t.get("/app/api/me", owner.cookie)).json();
  const ownerId = (await t.store.byEmail("ada@northwind.example"))?.id as string;
  assert.equal((await t.post(`/app/api/orgs/${owner.org}/members/${ownerId}/remove`, { proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie)).statusCode, 400, "last owner");
  assert.equal(me.orgs.length, 1);
  // an invitation link forwarded to someone else is no use to them
  await t.post(`/app/api/orgs/${owner.org}/invites`, { email: "val@northwind.example", role: "finance", proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie);
  const link = t.mail.reverse().find((m) => m.to.includes("val@northwind.example"))?.text.match(/invite#(\S+)/)?.[1];
  const stranger = await t.signup("eve@elsewhere.example", "10.7.0.1");
  assert.equal((await t.post("/app/api/invites/accept", { token: link }, stranger.cookie)).statusCode, 403);
  assert.equal((await t.get(`/app/api/orgs/${owner.org}/members`, stranger.cookie)).statusCode, 404);
});

test("organisations can't see each other's projects", async () => {
  const t = await setup();
  const a = await t.signup("ada@northwind.example");
  const b = await t.signup("bo@southwind.example", "10.8.0.1");
  const pa = await t.newProject(a);
  // b asks for a's project under b's own organisation, and under a's
  assert.equal((await t.get(`/app/api/orgs/${b.org}/projects/${pa.project.id}`, b.cookie)).statusCode, 404);
  assert.equal((await t.get(`/app/api/orgs/${a.org}/projects/${pa.project.id}`, b.cookie)).statusCode, 404);
  assert.equal((await t.post(`/app/api/orgs/${b.org}/projects/${pa.project.id}/rotate-key`, { proof: await t.proof(b.cookie, b.pk) }, b.cookie)).statusCode, 404);
  assert.match(pa.apiKey, /^rcsk_test_/, "accounts open in test mode: test keys only");
});

/* ---------- money ---------- */

async function fundedProject(t: Awaited<ReturnType<typeof setup>>) {
  const owner = await t.signup("ada@northwind.example");
  const p = await t.newProject(owner);
  const id = p.project.id;
  const d = await t.post(`/app/api/orgs/${owner.org}/projects/${id}/destinations`, { chain: "arbitrum", symbol: "USDC", address: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC", proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie);
  assert.equal(d.statusCode, 200, d.body);
  const top = await t.h.app.inject({ method: "POST", url: "/v1/top-up-addresses", headers: { authorization: `Bearer ${p.apiKey}` }, payload: { chain: "arbitrum" } });
  await t.h.payouts.ingestTopUp("arbitrum", top.json().address, { txHash: "0xt", logIndex: 0, token: USDC_ARB, amount: 10_000_000_000n, senders: ["0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65"], depth: 999, canonical: true, succeeded: true, seenAt: new Date() });
  t.h.advance(25 * 3600_000);
  return { owner, id, dest: (d.json() as { id: string }).id };
}

test("PEN: one person can't both create and approve a large payout", async () => {
  const t = await setup();
  const { owner, id, dest } = await fundedProject(t);
  const fin = await t.join(owner, "fin@northwind.example", "finance");
  const url = `/app/api/orgs/${owner.org}/projects/${id}`;
  const big = await t.post(`${url}/payouts`, { destinationId: dest, amount: "2500", reference: "Supplier invoice", idempotencyKey: "payout-big-0001", proof: await t.proof(fin.cookie, fin.pk) }, fin.cookie);
  assert.equal(big.statusCode, 201, big.body);
  assert.equal(big.json().needsSecondPerson, true);
  const pid = big.json().id as string;
  const self = await t.post(`${url}/payouts/${pid}/approve`, { proof: await t.proof(fin.cookie, fin.pk) }, fin.cookie);
  assert.equal(self.statusCode, 403, "the person who asked can't approve");
  // a fresh session or a new proof makes no difference: it's the same person
  const again = cookieOf(await t.login(fin.pk, "fin@northwind.example", "10.0.9.9"));
  assert.equal((await t.post(`${url}/payouts/${pid}/approve`, { proof: await t.proof(again, fin.pk) }, again)).statusCode, 403);
  const other = await t.post(`${url}/payouts/${pid}/approve`, { proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie);
  assert.equal(other.statusCode, 200, other.body);
  assert.equal(other.json().status, "queued");
  // a small one goes straight to the queue
  const small = await t.post(`${url}/payouts`, { destinationId: dest, amount: "25", reference: "Refund", idempotencyKey: "payout-small-001", proof: await t.proof(fin.cookie, fin.pk) }, fin.cookie);
  assert.equal(small.json().status, "queued");
});

/* ---------- recovery ---------- */

test("PEN: a recovery in progress can't touch keys, addresses or payouts", async () => {
  const t = await setup();
  const { owner, id, dest } = await fundedProject(t);
  const email = "ada@northwind.example";
  // Recovery: email code AND a recovery code. It starts a 72-hour wait, and both addresses hear.
  await t.post("/app/api/recover/code", { email }, "", "203.0.113.50");
  const start = await t.post("/app/api/recover/start", { email, code: t.lastCode(email), recoveryCode: owner.codes[0] }, "", "203.0.113.50");
  assert.equal(start.statusCode, 200, start.body);
  const { resume } = start.json() as { resume: string };
  assert.ok(t.mail.some((m) => m.subject === "Someone started recovering your Recievr account" && /recover\/cancel#/.test(m.text)));
  // Even the signed-in owner, with a fresh passkey touch, can't touch keys, addresses or payouts meanwhile.
  const url = `/app/api/orgs/${owner.org}/projects/${id}`;
  const locked: [string, Record<string, unknown>][] = [
    [`${url}/rotate-key`, {}],
    [`${url}/restricted-keys`, { label: "x", scopes: ["sessions:write"] }],
    [`${url}/settlement`, { address: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" }],
    [`${url}/destinations`, { chain: "arbitrum", symbol: "USDC", address: "0x976EA74026E726554dB657fA54763abd0C3a0aa9" }],
    [`${url}/payouts`, { destinationId: dest, amount: "25", reference: "x", idempotencyKey: "payout-locked-01" }],
  ];
  for (const [u, body] of locked) {
    const r = await t.post(u, { ...body, proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie);
    assert.equal(r.statusCode, 403, u);
    assert.equal(r.json().error.code, "RECOVERY_PENDING");
  }
  // Before the wait is over, the recovery opens nothing.
  t.tick(71 * 3600_000);
  assert.equal((await t.post("/app/api/recover/finish", { resume }, "", "203.0.113.50")).statusCode, 403);
  t.tick(2 * 3600_000);
  const fin = await t.post("/app/api/recover/finish", { resume }, "", "203.0.113.50");
  assert.equal(fin.statusCode, 200, fin.body);
  const rc = cookieOf(fin);
  // The recovery session can add a passkey and nothing else.
  for (const [u, body] of locked) assert.equal((await t.post(u, { ...body, proof: "x".repeat(20) }, rc)).statusCode, 403, u);
  assert.equal((await t.get(`/app/api/orgs/${owner.org}/projects`, rc)).statusCode, 403);
  assert.equal((await t.post("/app/api/step-up/options", {}, rc)).statusCode, 401);
  const o = (await t.post("/app/api/security/passkeys/options", {}, rc)).json() as Opts;
  const fresh = new SoftPasskey(ORIGIN, RP);
  const added = await t.post("/app/api/security/passkeys/finish", { flow: o.flow, response: fresh.create(o.options), name: "New phone" }, rc);
  assert.equal(added.statusCode, 200, added.body);
  assert.equal(added.json().signInAgain, true);
  // Recovery over: every session was signed out, and the new passkey signs in to an unlocked account.
  assert.equal((await t.get("/app/api/me", owner.cookie)).statusCode, 401);
  const back = cookieOf(await t.login(fresh, email));
  assert.equal((await t.post(`${url}/rotate-key`, { proof: await t.proof(back, fresh) }, back)).statusCode, 200);
});

test("recovery: the link in the email cancels it; a used recovery code is gone", async () => {
  const t = await setup();
  const owner = await t.signup("ada@northwind.example");
  const email = "ada@northwind.example";
  await t.post("/app/api/recover/code", { email }, "", "203.0.113.60");
  const start = await t.post("/app/api/recover/start", { email, code: t.lastCode(email), recoveryCode: owner.codes[1] }, "", "203.0.113.60");
  const { resume } = start.json() as { resume: string };
  const cancel = t.mail.find((m) => /recover\/cancel#/.test(m.text))?.text.match(/cancel#(\S+)/)?.[1];
  assert.equal((await t.post("/app/api/recover/cancel", { cancel })).statusCode, 200);
  assert.equal((await t.post("/app/api/recover/cancel", { cancel })).statusCode, 404, "once");
  t.tick(73 * 3600_000);
  assert.equal((await t.post("/app/api/recover/finish", { resume }, "", "203.0.113.60")).statusCode, 401, "cancelled recoveries never open");
  // the same recovery code can't start another
  t.tick(2 * 3600_000);
  await t.post("/app/api/recover/code", { email }, "", "203.0.113.61");
  assert.equal((await t.post("/app/api/recover/start", { email, code: t.lastCode(email), recoveryCode: owner.codes[1] }, "", "203.0.113.61")).statusCode, 401);
});

/* ---------- attack round 4: merchant accounts ---------- */

test("PEN: sign-in options look the same for an address with an account, one without, and one with many passkeys", async () => {
  const t = await setup();
  const ada = await t.signup("ada@northwind.example");
  const shape = async (email: string) => {
    const r = await t.post("/app/api/login/options", { email });
    assert.equal(r.statusCode, 200);
    const list = (r.json() as Opts).options.allowCredentials as { id: string; transports: string[] }[];
    return { n: list.length, transports: [...new Set(list.map((c) => c.transports.join(",")))], ids: list.map((c) => c.id) };
  };
  const real = await shape("ada@northwind.example");
  const none = await shape("nobody@northwind.example");
  assert.equal(real.n, none.n);
  assert.deepEqual(real.transports, none.transports);
  assert.deepEqual((await shape("nobody@northwind.example")).ids, none.ids, "asking twice gives the same answer");
  assert.equal((await t.login(ada.pk, "ada@northwind.example")).statusCode, 200, "the real passkey still signs in");
});

test("PEN: many project requests at once can't pass the limit or lose a project", async () => {
  const t = await setup();
  const owner = await t.signup("ada@northwind.example");
  // Registration takes a moment in real life; let the requests overlap.
  const engine = t.h.engine as unknown as { registerMerchant: (...x: unknown[]) => Promise<unknown> };
  const register = engine.registerMerchant.bind(engine);
  engine.registerMerchant = async (...x) => {
    await new Promise((r) => setTimeout(r, Math.random() * 30));
    return register(...x);
  };
  const proofs: string[] = [];
  for (let i = 0; i < LIMITS.maxProjectsPerOrg + 5; i++) proofs.push(await t.proof(owner.cookie, owner.pk));
  const results = await Promise.all(
    proofs.map((proof, i) => t.post(`/app/api/orgs/${owner.org}/projects`, { name: `Shop ${i}`, domain: "northwind.example", webhookUrl: "https://northwind.example/hooks", allowedOrigins: ["https://northwind.example"], chain: "arbitrum", symbol: "USDC", address: ADDR, proof }, owner.cookie)),
  );
  const made = results.filter((r) => r.statusCode === 201).map((r) => (r.json() as { project: { id: string } }).project.id);
  assert.equal(made.length, LIMITS.maxProjectsPerOrg);
  const org = await t.store.org(owner.org);
  assert.deepEqual([...(org?.projects ?? [])].sort(), [...made].sort(), "every project made is on the organisation");
});

test("PEN: a business name can't carry a web address into invitation emails", async () => {
  const t = await setup();
  assert.equal((await t.post("/app/api/signup/start", { email: "mallory@evil-corp.example" })).statusCode, 200);
  const v = await t.post("/app/api/signup/verify", { email: "mallory@evil-corp.example", code: t.lastCode("mallory@evil-corp.example") });
  const { ticket } = v.json() as { ticket: string };
  for (const orgName of ["Your account is locked, visit recievr-verify.com", "https://evil.example", "www evil", "Pay‮example", "Acme\nSubject: hi", "<b>Acme</b>"]) {
    const r = await t.post("/app/api/signup/passkey/options", { ticket, orgName });
    assert.equal(r.statusCode, 400, `${JSON.stringify(orgName)} was accepted`);
  }
  for (const orgName of ["Northwind Audio", "Smith & Sons, Ltd.", "Café Zürich", "株式会社 例"]) {
    assert.equal((await t.post("/app/api/signup/passkey/options", { ticket, orgName })).statusCode, 200, orgName);
  }
});

test("PEN: a member added today can't be the second person on a payout, and owners hear when someone joins", async () => {
  const t = await setup();
  const { owner, id, dest } = await fundedProject(t);
  const url = `/app/api/orgs/${owner.org}/projects/${id}`;
  // A taken-over admin invites a second account of their own as finance.
  const admin = await t.join(owner, "admin@northwind.example", "admin");
  assert.ok(t.mail.some((m) => m.to.includes("ada@northwind.example") && m.subject === "Someone joined your team on Recievr" && m.text.includes("admin@northwind.example")));
  const sock = await t.join(owner, "sock@northwind.example", "finance");
  const big = await t.post(`${url}/payouts`, { destinationId: dest, amount: "2500", reference: "Supplier invoice", idempotencyKey: "payout-big-0002", proof: await t.proof(admin.cookie, admin.pk) }, admin.cookie);
  assert.equal(big.statusCode, 201, big.body);
  const pid = big.json().id as string;
  const early = await t.post(`${url}/payouts/${pid}/approve`, { proof: await t.proof(sock.cookie, sock.pk) }, sock.cookie);
  assert.equal(early.statusCode, 403, "a member added a moment ago approved a payout");
  // Promoting a long-standing viewer resets the wait too.
  t.tick(25 * 3600_000);
  const fresh = async (who: { pk: SoftPasskey }, email: string) => cookieOf(await t.login(who.pk, email, "10.0.9.9"));
  const ownerC = await fresh(owner, "ada@northwind.example");
  const sockC = await fresh(sock, "sock@northwind.example");
  const view = await t.join({ ...owner, cookie: ownerC }, "view@northwind.example", "viewer");
  t.tick(25 * 3600_000);
  const o2 = await fresh(owner, "ada@northwind.example");
  const sock2 = await fresh(sock, "sock@northwind.example");
  const view2 = await fresh(view, "view@northwind.example");
  const accounts = await t.store.membershipsOf((await t.store.byEmail("view@northwind.example"))!.id);
  const viewId = accounts[0]!.accountId;
  assert.equal((await t.post(`/app/api/orgs/${owner.org}/members/${viewId}/role`, { role: "finance", proof: await t.proof(o2, owner.pk) }, o2)).statusCode, 200);
  assert.equal((await t.post(`${url}/payouts/${pid}/approve`, { proof: await t.proof(view2, view.pk) }, view2)).statusCode, 403, "just promoted, still waits");
  void sockC;
  // A day on, the member can approve.
  const ok = await t.post(`${url}/payouts/${pid}/approve`, { proof: await t.proof(sock2, sock.pk) }, sock2);
  assert.equal(ok.statusCode, 200, ok.body);
});

test("PEN: junk, oversized and prototype-poisoning bodies on every route never crash the server or pollute objects", async () => {
  const t = await setup();
  const owner = await t.signup("ada@northwind.example");
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../src/app-server.ts", import.meta.url), "utf8");
  const routes = [...src.matchAll(/app\.post\(\s*"(\/app\/api\/[^"]+)"/g)].map((m) => m[1]!.replace(/:org/g, owner.org).replace(/:[a-z]+/g, "abcdef123"));
  assert.ok(routes.length > 25, `found ${routes.length} routes`);
  const deep: Record<string, unknown> = {};
  let at = deep;
  for (let i = 0; i < 200; i++) at = (at.x = {}) as Record<string, unknown>;
  const junk: unknown[] = [
    JSON.parse('{"__proto__": {"polluted": true}, "email": "a@b.co"}'),
    { constructor: { prototype: { polluted: true } } },
    { email: ["a@b.co"], code: { $gt: "" } },
    { email: 12, ticket: null, proof: true, flow: 1e309 },
    { email: "a@b.co".padEnd(10_000, "x") },
    { response: { id: "x", rawId: "x", type: "public-key", response: { clientDataJSON: "%%%", authenticatorData: "", signature: "" } }, flow: "f".repeat(30) },
    deep,
    [],
    "not an object",
  ];
  for (const url of routes) {
    for (const body of junk) {
      const r = await t.post(url, body, owner.cookie);
      assert.ok(r.statusCode < 500, `${url} answered ${r.statusCode} to ${JSON.stringify(body).slice(0, 60)}: ${r.body.slice(0, 200)}`);
    }
    const huge = await t.app.inject({ method: "POST", url, payload: JSON.stringify({ email: "x".repeat(40_000) }), headers: { origin: ORIGIN, "x-recievr-app": "1", cookie: owner.cookie, "content-type": "application/json" } });
    assert.ok([400, 413].includes(huge.statusCode), `${url} took a 40 KB body (${huge.statusCode})`);
  }
  assert.equal(({} as Record<string, unknown>).polluted, undefined, "Object.prototype was polluted");
});

/* ---------- project setup ---------- */

test("project setup: use case, webhook address and a signed test send", async () => {
  const t = await setup();
  const owner = await t.signup("ada@northwind.example");
  const proof = await t.proof(owner.cookie, owner.pk);
  const made = await t.post(`/app/api/orgs/${owner.org}/projects`, { name: "Northwind", domain: "northwind.example", webhookUrl: "https://northwind.example/hooks", allowedOrigins: ["https://northwind.example"], chain: "arbitrum", symbol: "USDC", address: ADDR, useCase: "invoices", proof }, owner.cookie);
  assert.equal(made.statusCode, 201, made.body);
  const id = (made.json() as { project: { id: string; useCase: string } }).project.id;
  assert.equal(made.json().project.useCase, "invoices");
  const url = `/app/api/orgs/${owner.org}/projects/${id}`;

  // an unknown use case is refused by the schema
  assert.equal((await t.post(`${url}/use-case`, { useCase: "casino" }, owner.cookie)).statusCode, 400);
  const uc = await t.post(`${url}/use-case`, { useCase: "store" }, owner.cookie);
  assert.equal(uc.statusCode, 200, uc.body);
  assert.equal(uc.json().project.useCase, "store");

  // what the test send delivers: one signed webhook.test event to the project's own address
  const sent: { url: string; headers: Record<string, string>; body: string }[] = [];
  let answer = 200;
  (t.h.engine as unknown as { ports: { webhooks: { post: (u: URL, ip: string, h: Record<string, string>, b: string) => Promise<number> } } }).ports.webhooks.post = async (u, _ip, headers, body) => {
    sent.push({ url: u.toString(), headers, body });
    return answer;
  };
  const ok = await t.post(`${url}/webhook/test`, {}, owner.cookie);
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().delivered, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.url, "https://northwind.example/hooks");
  assert.ok(sent[0]?.headers["recievr-signature"], "signed like a real event");
  const ev = JSON.parse(sent[0]?.body ?? "{}") as { type: string; livemode: boolean; data: Record<string, unknown> };
  assert.equal(ev.type, "webhook.test");
  assert.equal(ev.livemode, false);
  assert.deepEqual(Object.keys(ev.data).sort(), ["message", "project_id"], "no payment in a test event");
  // not queued: nothing is retried or shown as a payment event
  assert.equal((await t.h.engine.webhookLog(id)).filter((o) => o.event.type === "webhook.test").length, 0);

  assert.ok((await t.get(`/app/api/orgs/${owner.org}/projects`, owner.cookie)).json()[0].webhookCheckedAt, "a working webhook is remembered");
  answer = 401;
  const bad = await t.post(`${url}/webhook/test`, {}, owner.cookie);
  assert.equal(bad.json().delivered, false);
  assert.match(bad.json().problem, /signing secret/);

  // changing the address needs a passkey touch
  assert.equal((await t.post(`${url}/webhook`, { webhookUrl: "https://northwind.example/new" }, owner.cookie)).statusCode, 400);
  const moved = await t.post(`${url}/webhook`, { webhookUrl: "https://northwind.example/new", proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie);
  assert.equal(moved.statusCode, 200, moved.body);
  assert.equal(moved.json().project.webhookUrl, "https://northwind.example/new");
  assert.equal(moved.json().project.webhookCheckedAt, null, "a new address needs a new test");

  // the button can't be used to hammer a server
  let limited = 0;
  for (let i = 0; i < 6; i++) if ((await t.post(`${url}/webhook/test`, {}, owner.cookie)).statusCode === 429) limited++;
  assert.ok(limited >= 3, `test sends are limited (${limited})`);
});

test("project setup: a viewer can't send tests or change the webhook, and other organisations can't reach it", async () => {
  const t = await setup();
  const owner = await t.signup("ada@northwind.example");
  const p = await t.newProject(owner);
  const viewer = await t.join(owner, "vi@northwind.example", "viewer");
  const url = `/app/api/orgs/${owner.org}/projects/${p.project.id}`;
  assert.equal((await t.post(`${url}/webhook/test`, {}, viewer.cookie)).statusCode, 403);
  assert.equal((await t.post(`${url}/use-case`, { useCase: "store" }, viewer.cookie)).statusCode, 403);
  assert.equal((await t.post(`${url}/webhook`, { webhookUrl: "https://evil.example/x", proof: await t.proof(viewer.cookie, viewer.pk) }, viewer.cookie)).statusCode, 403);
  const other = await t.signup("bo@southwind.example", "10.8.0.1");
  assert.equal((await t.post(`/app/api/orgs/${other.org}/projects/${p.project.id}/webhook/test`, {}, other.cookie)).statusCode, 404);
});

/* ---------- going live ---------- */

const BUSINESS = { legalName: "Northwind Audio Ltd", country: "gb", website: "northwind.example", sells: "Headphones and speakers, shipped in the UK", monthlyVolume: "10k-100k", applicantRole: "Founder" };

test("live dashboard: live payments at once with no account limits; approval adds none; a decline stops them and says why", async () => {
  const t = await setup("live");
  const owner = await t.signup("ada@northwind.example");
  assert.equal(owner.body.org.mode, "live");
  const url = `/app/api/orgs/${owner.org}`;
  assert.equal((await t.get(`${url}/review`, owner.cookie)).json().review.status, "draft");

  // a live project at once, with no review and no limits of its own
  const early = await t.post(`${url}/projects`, { name: "Northwind", domain: "northwind.example", webhookUrl: "https://northwind.example/hooks", allowedOrigins: ["https://northwind.example"], chain: "arbitrum", symbol: "USDC", address: ADDR, singleAddress: true, proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie);
  assert.equal(early.statusCode, 201, early.body);
  assert.match(early.json().apiKey, /^rcsk_live_/);
  assert.equal((await t.get(`${url}/limits`, owner.cookie)).json().level, null, "no account limits");
  assert.equal((await t.h.engine.merchant(early.json().project.id)).limits, undefined, "nor on the project");

  // details are checked, and need a passkey touch
  assert.equal((await t.post(`${url}/review`, { business: BUSINESS, submit: true }, owner.cookie)).statusCode, 400);
  const bad = await t.post(`${url}/review`, { business: { ...BUSINESS, country: "Britain".slice(0, 2) + "1" }, submit: true, proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie);
  assert.equal(bad.statusCode, 400);
  const saved = await t.post(`${url}/review`, { business: BUSINESS, submit: false, proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie);
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().review.status, "draft");
  assert.equal(saved.json().review.business.country, "GB");
  assert.equal(saved.json().review.business.website, "https://northwind.example");

  // a developer can't send the business details
  const dev = await t.join(owner, "dev@northwind.example", "developer");
  assert.equal((await t.post(`${url}/review`, { business: BUSINESS, submit: true, proof: await t.proof(dev.cookie, dev.pk) }, dev.cookie)).statusCode, 403);

  const sent = await t.post(`${url}/review`, { business: BUSINESS, submit: true, proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie);
  assert.equal(sent.json().review.status, "submitted");
  // once sent, it can't be quietly changed
  assert.equal((await t.post(`${url}/review`, { business: { ...BUSINESS, sells: "Something else" }, submit: false, proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie)).statusCode, 409);

  // Recievr's owners see it, and a decline needs a reason
  const list = await t.accounts.reviews();
  assert.deepEqual(list.map((r) => [r.org.id, r.owners]), [[owner.org, ["ada@northwind.example"]]]);
  assert.ok("refused" in (await t.accounts.decide(owner.org, false, null, "boss@recievr.example", "10.9.9.9")));
  const no = await t.accounts.decide(owner.org, false, "Your website doesn't load. Send it again once it's up.", "boss@recievr.example", "10.9.9.9");
  assert.ok(!("refused" in no));
  const seen = (await t.get(`${url}/review`, owner.cookie)).json().review;
  assert.equal(seen.status, "declined");
  assert.match(seen.note, /website doesn't load/);
  assert.equal(seen.decidedBy, undefined, "who decided stays with Recievr");
  assert.ok(t.mail.some((m) => m.to.includes("ada@northwind.example") && m.subject === "About your business details"));
  // a decision can't be made twice
  assert.ok("refused" in (await t.accounts.decide(owner.org, true, null, "boss@recievr.example", "10.9.9.9")));
  // declined: nothing with money until it's sent again and approved
  const stopped = await t.post(`${url}/projects`, { name: "Second", domain: "northwind.example", webhookUrl: "https://northwind.example/hooks", allowedOrigins: ["https://northwind.example"], chain: "arbitrum", symbol: "USDC", address: ADDR, singleAddress: true, proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie);
  assert.equal(stopped.json().error.code, "REVIEW_DECLINED");

  // send again, approve, and live projects open with live keys
  await t.post(`${url}/review`, { business: BUSINESS, submit: true, proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie);
  assert.ok(!("refused" in (await t.accounts.decide(owner.org, true, null, "boss@recievr.example", "10.9.9.9"))));
  assert.ok(t.mail.some((m) => m.to.includes("ada@northwind.example") && m.subject === "Your business is verified"));
  assert.equal((await t.get("/app/api/me", owner.cookie)).json().orgs[0].review, "approved");
  assert.equal((await t.get(`${url}/limits`, owner.cookie)).json().level, null, "approving adds no limits");
  // a live project needs only the wallet address
  const live = await t.post(`${url}/projects`, { name: "Northwind", domain: "northwind.example", webhookUrl: "https://northwind.example/hooks", allowedOrigins: ["https://northwind.example"], chain: "arbitrum", symbol: "USDC", address: ADDR, useCase: "store", proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie);
  assert.equal(live.statusCode, 201, live.body);
  assert.match(live.json().apiKey, /^rcsk_live_/);
});

test("live: an owner of Recievr can cap any live business that isn't declined; old automatic starter limits come off only on --apply", async () => {
  const t = await setup("live");
  const a = await t.signup("ada@northwind.example");
  // no details sent, and still an owner can put limits on it
  const set = await t.accounts.setLevel(a.org, "starter", {}, "boss@recievr.example", "10.9.9.9");
  assert.ok(!("refused" in set), JSON.stringify(set));
  assert.equal((await t.get(`/app/api/orgs/${a.org}/limits`, a.cookie)).json().level.tier, "starter");

  // a business from before: starter limits set by sign-up itself
  const b = await t.signup("bo@southwind.example");
  const old = (await t.store.org(b.org))!;
  await t.store.putOrg({ ...old, level: { tier: "starter", perCheckoutCents: 50_000, monthlyCents: 200_000, setAt: new Date().toISOString(), setBy: "automatic" } });
  const dry = await t.store.automaticStarters(false);
  assert.deepEqual(dry.map((o) => o.id), [b.org], "only the automatic one, not the one an owner set");
  assert.equal((await t.store.org(b.org))!.level?.tier, "starter", "a dry run writes nothing");
  const done = await t.store.automaticStarters(true);
  assert.deepEqual(done.map((o) => o.id), [b.org]);
  assert.equal((await t.store.org(b.org))!.level, undefined);
  assert.equal((await t.store.org(a.org))!.level?.tier, "starter", "an owner's choice is kept");
  assert.deepEqual(await t.store.automaticStarters(false), [], "nothing left");
});

test("test dashboard: business details are sent from the live dashboard, never here", async () => {
  const t = await setup();
  const owner = await t.signup("ada@northwind.example");
  assert.equal(owner.body.org.mode, "test");
  const r = await t.post(`/app/api/orgs/${owner.org}/review`, { business: BUSINESS, submit: true, proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie);
  assert.equal(r.statusCode, 400);
  assert.equal((await t.get(`/app/api/orgs/${owner.org}/review`, owner.cookie)).json().review, null);
  // and test projects still need no approval
  await t.newProject(owner);
});

/* ---------- one sign-in flow ---------- */

import { totp as _totp, unbase32 } from "../src/owner.js";
import type { LinkRequest } from "../src/app-server.js";
const totpNow = (secret: string, ms: number, shift = 0) => _totp(unbase32(secret), Math.floor(ms / 30_000) + shift);

/** Signs up the way the dashboard does: email, password, then the emailed code. */
async function signupPw(t: Awaited<ReturnType<typeof setup>>, email: string, password: string, ip = "10.0.0.1") {
  await t.post("/app/api/signup/start", { email }, "", ip);
  const v = await t.post("/app/api/signup/verify", { email, code: t.lastCode(email) }, "", ip);
  const { ticket } = v.json() as { ticket: string };
  const f = await t.post("/app/api/signup/password", { ticket, password, orgName: "Northwind Audio" }, "", ip);
  assert.equal(f.statusCode, 201, f.body);
  return { cookie: cookieOf(f), org: (f.json() as { org: { id: string } }).org.id, codes: (f.json() as { recoveryCodes: string[] }).recoveryCodes };
}
const confirmCode = (t: Awaited<ReturnType<typeof setup>>) => [...t.mail].reverse().find((m) => /confirmation code/.test(m.subject))!.subject.match(/(\d{6})/)![1]!;
const emailProof = async (t: Awaited<ReturnType<typeof setup>>, cookie: string) => {
  await t.post("/app/api/step-up/email", {}, cookie);
  const r = await t.post("/app/api/step-up/code", { method: "email", code: confirmCode(t) }, cookie);
  assert.equal(r.statusCode, 200, r.body);
  return (r.json() as { proof: string }).proof;
};

test("sign-up: email, password and the emailed code; weak passwords refused in plain words", async () => {
  const t = await setup();
  await t.post("/app/api/signup/start", { email: "ada@northwind.example" });
  const { ticket } = (await t.post("/app/api/signup/verify", { email: "ada@northwind.example", code: t.lastCode("ada@northwind.example") })).json() as { ticket: string };
  for (const weak of ["short", "password12345", "aaaaaaaaaaaa"]) assert.equal((await t.post("/app/api/signup/password", { ticket, password: weak })).statusCode, 400, weak);
  assert.equal((await t.post("/app/api/signup/password", { ticket, password: null })).statusCode, 400, "a password is needed");
  const ok = await t.post("/app/api/signup/password", { ticket, password: "blue harbour lantern 42" });
  assert.equal(ok.statusCode, 201, ok.body);
  const me = (await t.get("/app/api/me", cookieOf(ok))).json();
  assert.deepEqual([me.password, me.authenticator, me.passkeys.length], [true, false, 0]);
});

test("sign-in without a passkey: email and password, then the emailed code or link; wrong password and unknown address look the same", async () => {
  const t = await setup();
  await signupPw(t, "ada@northwind.example", "blue harbour lantern 42");
  const wrong = await t.post("/app/api/signin/password", { email: "ada@northwind.example", password: "not the one at all" });
  const nobody = await t.post("/app/api/signin/password", { email: "zed@northwind.example", password: "not the one at all" });
  assert.equal(wrong.statusCode, 401);
  assert.equal(wrong.body, nobody.body);

  const p = await t.post("/app/api/signin/password", { email: "ada@northwind.example", password: "blue harbour lantern 42" }, "", "10.0.0.2");
  assert.equal(p.statusCode, 200, p.body);
  assert.equal(p.headers["set-cookie"], undefined, "no session before the second step");
  const step = p.json() as { flow: string; next: string };
  assert.equal(step.next, "email");
  assert.equal((await t.post("/app/api/signin/code", { flow: step.flow, code: "000000" }, "", "10.0.0.2")).statusCode, 401);
  const done = await t.post("/app/api/signin/code", { flow: step.flow, code: t.lastCode("ada@northwind.example") }, "", "10.0.0.2");
  assert.equal(done.statusCode, 200, done.body);
  assert.match(cookieOf(done), /^__Host-recievr_app=/);

  await t.post("/app/api/signin/password", { email: "ada@northwind.example", password: "blue harbour lantern 42" }, "", "10.0.0.2");
  const link = [...t.mail].reverse().find((m) => /sign-in code/.test(m.subject))!.text.match(/signin#link=(\S+)/)![1];
  assert.equal((await t.post("/app/api/signin/link", { link }, "", "10.0.0.2")).statusCode, 200);
  assert.equal((await t.post("/app/api/signin/link", { link }, "", "10.0.0.2")).statusCode, 401, "a link works once");
});

test("sign-in with a passkey added: password then the passkey, or the emailed link when the passkey isn't at hand; or the passkey alone", async () => {
  const t = await setup();
  const s = await signupPw(t, "bea@northwind.example", "copper meadow violin 7");
  // add a passkey, confirmed by an emailed code
  const pk = new SoftPasskey(ORIGIN, RP);
  const o = await t.post("/app/api/security/passkeys/options", { proof: await emailProof(t, s.cookie) }, s.cookie);
  assert.equal(o.statusCode, 200, o.body);
  const { flow: af, options: ao } = o.json() as Opts;
  assert.equal((await t.post("/app/api/security/passkeys/finish", { flow: af, response: pk.create(ao), name: "Phone" }, s.cookie)).statusCode, 200);

  const p = (await t.post("/app/api/signin/password", { email: "bea@northwind.example", password: "copper meadow violin 7" })).json() as { flow: string; next: string; options: Record<string, unknown> };
  assert.equal(p.next, "passkey");
  const viaPk = await t.post("/app/api/signin/passkey", { flow: p.flow, response: pk.get(p.options) });
  assert.equal(viaPk.statusCode, 200, viaPk.body);

  const p2 = (await t.post("/app/api/signin/password", { email: "bea@northwind.example", password: "copper meadow violin 7" })).json() as { flow: string };
  const instead = await t.post("/app/api/signin/email-instead", { flow: p2.flow });
  assert.equal(instead.statusCode, 200, instead.body);
  const e = instead.json() as { flow: string; next: string };
  assert.equal(e.next, "email");
  assert.equal((await t.post("/app/api/signin/code", { flow: e.flow, code: t.lastCode("bea@northwind.example") })).statusCode, 200);

  // the passkey on its own
  assert.equal((await t.login(pk, "bea@northwind.example")).statusCode, 200);
  // a wrong password never reaches the passkey step
  assert.equal((await t.post("/app/api/signin/password", { email: "bea@northwind.example", password: "copper meadow violin 8" })).statusCode, 401);
});

test("an authenticator app, once added, is the second step; a recovery code stands in once for a lost phone", async () => {
  const t = await setup();
  const s = await signupPw(t, "cy@northwind.example", "silver orchard kettle 9");
  const st = await t.post("/app/api/security/authenticator/start", { proof: await emailProof(t, s.cookie) }, s.cookie);
  assert.equal(st.statusCode, 200, st.body);
  const { secret, otpauth } = st.json() as { secret: string; otpauth: string };
  assert.match(otpauth, /^otpauth:\/\/totp\/Recievr/);
  const now = Date.now();
  assert.equal((await t.post("/app/api/security/authenticator/finish", { code: "123456" }, s.cookie)).statusCode, 400);
  assert.equal((await t.post("/app/api/security/authenticator/finish", { code: totpNow(secret, now) }, s.cookie)).statusCode, 200);
  t.tick(60_000);
  const p = (await t.post("/app/api/signin/password", { email: "cy@northwind.example", password: "silver orchard kettle 9" })).json() as { flow: string; next: string };
  assert.equal(p.next, "authenticator");
  assert.equal((await t.post("/app/api/signin/code", { flow: p.flow, code: totpNow(secret, now + 60_000) })).statusCode, 200);
  t.tick(60_000);
  const p2 = (await t.post("/app/api/signin/password", { email: "cy@northwind.example", password: "silver orchard kettle 9" })).json() as { flow: string };
  assert.equal((await t.post("/app/api/signin/code", { flow: p2.flow, code: s.codes[0] })).statusCode, 200);
  assert.equal((await t.get("/app/api/me", s.cookie)).json().recoveryCodesLeft, 9);
});

test("a password reset by email ends every session and pauses money changes for a day", async () => {
  const t = await setup();
  const s = await signupPw(t, "di@northwind.example", "copper meadow violin 7");
  await t.post("/app/api/reset/code", { email: "di@northwind.example" });
  const code = t.lastCode("di@northwind.example");
  assert.equal((await t.post("/app/api/reset", { email: "di@northwind.example", code, password: "short" })).statusCode, 400);
  assert.equal((await t.post("/app/api/reset", { email: "di@northwind.example", code, password: "silver orchard kettle 9" })).statusCode, 200);
  assert.equal((await t.get("/app/api/me", s.cookie)).statusCode, 401, "every session ended");
  const signIn = async () => {
    const p = (await t.post("/app/api/signin/password", { email: "di@northwind.example", password: "silver orchard kettle 9" })).json() as { flow: string };
    return cookieOf(await t.post("/app/api/signin/code", { flow: p.flow, code: t.lastCode("di@northwind.example") }));
  };
  const project = (proof: string, cookie: string) => t.post(`/app/api/orgs/${s.org}/projects`, { name: "Northwind", domain: "northwind.example", webhookUrl: "https://northwind.example/hooks", allowedOrigins: ["https://northwind.example"], chain: "arbitrum", symbol: "USDC", address: ADDR, proof }, cookie);
  const c1 = await signIn();
  assert.ok((await t.get("/app/api/me", c1)).json().holdUntil);
  const held = await project(await emailProof(t, c1), c1);
  assert.equal(held.statusCode, 403);
  assert.match(held.body, /SECURITY_HOLD/);
  t.tick(LIMITS.holdAfterResetMs + 1000);
  const c2 = await signIn();
  assert.equal((await project(await emailProof(t, c2), c2)).statusCode, 201);
});

/* ---------- test mode inside the live dashboard ---------- */

test("test mode: the live dashboard reaches the person's test projects through a signed one-way link, and nothing else", async () => {
  const { linkSignature } = await import("../src/app-server.js");
  const SECRET = "s".repeat(40);
  const th = await harness({ sandbox: true });
  const tstore = new AccountStore(pgliteClient(new PGlite()), new AesGcmSealer([["k1", randomBytes(32)]]), "test-pepper-".repeat(4));
  await tstore.migrate();
  const tacc = new Accounts(tstore, { origin: "https://app.pay.example.com", rpID: RP, rpName: "Recievr" }, { send: async () => {} }, Date.now, undefined, "test");
  const testApp = buildAppServer({ publicUrl: "https://pay.example", engine: th.engine, payouts: th.payouts, accounts: tacc, testLink: { secret: SECRET } });
  const url = await testApp.listen({ port: 0, host: "127.0.0.1" });
  try {
    const live = await setup("live");
    const liveApp = buildAppServer({ publicUrl: "https://pay.example", engine: live.h.engine, payouts: live.h.payouts, accounts: live.accounts, testLink: { url, secret: SECRET } });
    await liveApp.ready();
    const s = await signupPw(live, "eve@northwind.example", "harbour cedar pebble 5");
    const call = (method: "GET" | "POST", path: string, payload?: object, cookie = s.cookie) =>
      liveApp.inject({ method, url: `/app/api/test/${path}`, remoteAddress: "10.0.0.1", headers: { origin: ORIGIN, "x-recievr-app": "1", cookie }, ...(payload ? { payload } : {}) });
    assert.equal((await liveApp.inject({ method: "GET", url: "/app/api/options" })).json().testMode, true);
    const me = await call("GET", "me");
    assert.equal(me.statusCode, 200, me.body);
    const testOrg = (me.json() as { orgs: { id: string; mode: string; name: string }[] }).orgs[0]!;
    assert.deepEqual([testOrg.mode, testOrg.name], ["test", "Northwind Audio"]);
    // a test project with no extra confirmation: it's test coins, and they're signed in on live
    const made = await call("POST", `orgs/${testOrg.id}/projects`, { name: "Northwind", domain: "northwind.example", webhookUrl: "https://northwind.example/hooks", allowedOrigins: ["https://northwind.example"], chain: "arbitrum", symbol: "USDC", address: ADDR, proof: "test-mode-no-proof" });
    assert.equal(made.statusCode, 201, made.body);
    assert.match((made.json() as { apiKey: string }).apiKey, /^rcsk_test_/);
    assert.equal(((await call("GET", `orgs/${testOrg.id}/projects`)).json() as unknown[]).length, 1);
    // the same test account every time
    assert.equal((await call("GET", "me")).json().orgs[0].id, testOrg.id);
    // team, security and business details aren't reachable through test mode
    for (const path of [`orgs/${testOrg.id}/members`, `orgs/${testOrg.id}/invites`, "security/password", "logout-everywhere", `orgs/${testOrg.id}/review`]) assert.equal((await call("POST", path, {})).statusCode, 404, path);
    // signed out on live: nothing
    assert.equal((await call("GET", "me", undefined, "")).statusCode, 401);

    // forged, stale or off-list requests to the test side are refused
    const m: LinkRequest = { at: Date.now(), email: "mallory@northwind.example", live: "acct_000000000000000000", orgName: "X Co", method: "GET", path: "me" };
    const send = (msg: LinkRequest, sig: string) => testApp.inject({ method: "POST", url: "/internal/link/proxy", payload: msg, headers: { "x-recievr-link": sig } });
    assert.equal((await send(m, "")).statusCode, 403);
    assert.equal((await send(m, linkSignature("wrong".repeat(8), m))).statusCode, 403);
    assert.equal((await send({ ...m, at: m.at - 120_000 }, linkSignature(SECRET, { ...m, at: m.at - 120_000 }))).statusCode, 403);
    assert.equal((await send({ ...m, path: "security/password" }, linkSignature(SECRET, { ...m, path: "security/password" }))).statusCode, 403);
    assert.equal((await send({ ...m, path: "me" }, linkSignature(SECRET, { ...m, path: "options" }))).statusCode, 403, "the signature covers the path");
    // and the live side has no such door
    assert.equal((await liveApp.inject({ method: "POST", url: "/internal/link/proxy", payload: m, headers: { "x-recievr-link": linkSignature(SECRET, m) } })).statusCode, 404);
  } finally {
    await testApp.close();
  }
});

/* ---------- PEN: sign-in and sign-up attacked ---------- */

test("PEN: emailed sign-in codes can't be guessed across many sign-ins or many networks", async () => {
  const t = await setup();
  await signupPw(t, "gus@northwind.example", "harbour cedar pebble 5");
  let refused = 0;
  for (let i = 0; i < 6; i++) {
    const ip = `10.9.${i}.1`;
    const p = (await t.post("/app/api/signin/password", { email: "gus@northwind.example", password: "harbour cedar pebble 5" }, "", ip)).json() as { flow: string };
    for (let j = 0; j < 3; j++) {
      const r = await t.post("/app/api/signin/code", { flow: p.flow, code: String(100000 + i * 10 + j) }, "", ip);
      if (r.statusCode === 429) refused++;
    }
  }
  assert.ok(refused > 0, "the account stops taking guesses after 10 wrong codes, wherever they come from");
  // even the right code is refused while the limit holds
  const p = (await t.post("/app/api/signin/password", { email: "gus@northwind.example", password: "harbour cedar pebble 5" }, "", "10.9.99.1")).json() as { flow: string };
  assert.equal((await t.post("/app/api/signin/code", { flow: p.flow, code: t.lastCode("gus@northwind.example") }, "", "10.9.99.1")).statusCode, 429);
  t.tick(LIMITS.wrongCodeWindowMs + 1000);
  const p2 = (await t.post("/app/api/signin/password", { email: "gus@northwind.example", password: "harbour cedar pebble 5" }, "", "10.9.99.2")).json() as { flow: string };
  assert.equal((await t.post("/app/api/signin/code", { flow: p2.flow, code: t.lastCode("gus@northwind.example") }, "", "10.9.99.2")).statusCode, 200);
});

test("PEN: a sign-in's code only finishes that sign-in; codes, links and flows can't cross accounts", async () => {
  const t = await setup();
  await signupPw(t, "hal@northwind.example", "harbour cedar pebble 5");
  await signupPw(t, "ivy@northwind.example", "copper meadow violin 7");
  const h = (await t.post("/app/api/signin/password", { email: "hal@northwind.example", password: "harbour cedar pebble 5" })).json() as { flow: string };
  const i = (await t.post("/app/api/signin/password", { email: "ivy@northwind.example", password: "copper meadow violin 7" })).json() as { flow: string };
  const ivyCode = t.lastCode("ivy@northwind.example");
  assert.equal((await t.post("/app/api/signin/code", { flow: h.flow, code: ivyCode })).statusCode, 401, "ivy's code doesn't open hal's sign-in");
  // a made-up flow, an empty one and a passkey step that doesn't exist
  assert.equal((await t.post("/app/api/signin/code", { flow: "00000000-0000-0000-0000-000000000000", code: "123456" })).statusCode, 401);
  assert.equal((await t.post("/app/api/signin/passkey", { flow: i.flow, response: { id: "x", rawId: "x", type: "public-key", response: {} } })).statusCode, 401, "an email step isn't a passkey step");
  assert.equal((await t.post("/app/api/signin/email-instead", { flow: i.flow })).statusCode, 401, "email-instead only from a passkey step");
  assert.equal((await t.post("/app/api/signin/link", { link: "A".repeat(43) })).statusCode, 401);
});

test("PEN: a session can't guess its way to a confirmation, and the last way in can't be removed", async () => {
  const t = await setup();
  const s = await signupPw(t, "joy@northwind.example", "harbour cedar pebble 5");
  let limited = false;
  for (let i = 0; i < 12; i++) {
    const r = await t.post("/app/api/step-up/code", { method: "email", code: String(200000 + i) }, s.cookie);
    if (r.statusCode === 429) limited = true;
  }
  assert.ok(limited, "wrong confirmation codes are limited per account");
  const t2 = await setup();
  const pkUser = await t2.signup("kit@northwind.example");
  const me = (await t2.get("/app/api/me", pkUser.cookie)).json() as { passkeys: { id: string }[] };
  const r = await t2.post("/app/api/security/passkeys/remove", { id: me.passkeys[0]!.id, proof: await t2.proof(pkUser.cookie, pkUser.pk) }, pkUser.cookie);
  assert.equal(r.statusCode, 400, "a passkey-only account keeps its only passkey");
  const t3 = await setup();
  const pw = await signupPw(t3, "lea@northwind.example", "harbour cedar pebble 5");
  const removing = await t3.post("/app/api/security/password", { password: null, proof: await emailProof(t3, pw.cookie) }, pw.cookie);
  assert.equal(removing.statusCode, 400, "a password-only account keeps its password");
});

test("PEN: the new sign-in routes refuse other sites, and never say whether an address has an account", async () => {
  const t = await setup();
  await signupPw(t, "max@northwind.example", "harbour cedar pebble 5");
  for (const url of ["/app/api/signin/password", "/app/api/signin/code", "/app/api/signin/link", "/app/api/signin/passkey", "/app/api/signin/email-instead", "/app/api/signup/password", "/app/api/reset/code", "/app/api/reset", "/app/api/step-up/code", "/app/api/security/password"]) {
    const evil = await t.app.inject({ method: "POST", url, payload: {}, headers: { origin: "https://evil.example", "x-recievr-app": "1" } });
    assert.equal(evil.statusCode, 403, url);
    const noHeader = await t.app.inject({ method: "POST", url, payload: {}, headers: { origin: ORIGIN } });
    assert.equal(noHeader.statusCode, 403, url);
  }
  const a = await t.post("/app/api/reset/code", { email: "max@northwind.example" });
  const b = await t.post("/app/api/reset/code", { email: "nobody@northwind.example" });
  assert.equal(a.body, b.body);
  const w1 = await t.post("/app/api/signin/password", { email: "max@northwind.example", password: "wrong wrong wrong" }, "", "10.7.0.1");
  const w2 = await t.post("/app/api/signin/password", { email: "nobody@northwind.example", password: "wrong wrong wrong" }, "", "10.7.0.2");
  assert.equal(w1.body, w2.body);
  assert.equal(w1.statusCode, w2.statusCode);
  // stored passwords are slow hashes, never the password
  const acct = await t.store.byEmail("max@northwind.example");
  assert.match(acct!.password!, /^s1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/);
  const raw = await t.db.query<{ sealed: string }>("select sealed from recievr_accounts");
  assert.ok(raw.rows.every((r) => !r.sealed.includes("harbour")));
});

test("PEN: password guessing slows down per network and per address, and a reset can't be locked by strangers", async () => {
  const t = await setup();
  await signupPw(t, "ned@northwind.example", "harbour cedar pebble 5");
  let slowed = false;
  for (let i = 0; i < 12; i++) {
    const r = await t.post("/app/api/signin/password", { email: "ned@northwind.example", password: `guess number ${i} x` }, "", "10.6.0.1");
    if (r.statusCode === 429) slowed = true;
  }
  assert.ok(slowed, "repeated wrong passwords are slowed");
  // the owner, from the network they signed up on, still gets in
  const p = await t.post("/app/api/signin/password", { email: "ned@northwind.example", password: "harbour cedar pebble 5" }, "", "10.0.0.1");
  assert.equal(p.statusCode, 200, p.body);
  // a stranger sending wrong reset codes doesn't use up the owner's code allowance
  for (let i = 0; i < 12; i++) await t.post("/app/api/reset", { email: "ned@northwind.example", code: "000000", password: "silver orchard kettle 9" }, "", `10.4.${i}.1`);
  const flow = (p.json() as { flow: string }).flow;
  assert.equal((await t.post("/app/api/signin/code", { flow, code: t.lastCode("ned@northwind.example") }, "", "10.0.0.1")).statusCode, 200);
  // a guesser spread across new networks is slowed at the address
  let spread = false;
  for (let i = 0; i < 10; i++) if ((await t.post("/app/api/signin/password", { email: "ned@northwind.example", password: `spread ${i} guess x` }, "", `10.3.${i}.1`)).statusCode === 429) spread = true;
  assert.ok(spread, "many networks guessing one address are slowed");
});

/* ---------- verification levels and limits ---------- */

test("levels: an owner caps a business, every live project shares its limits, and it can ask for more", async () => {
  const t = await setup("live");
  const owner = await t.signup("ada@northwind.example");
  const url = `/app/api/orgs/${owner.org}`;
  // nothing to raise while it has no limits
  assert.equal((await t.post(`${url}/limits/raise`, { monthlyCents: 2_000_000, note: "We sell audio gear online.", proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie)).statusCode, 409);
  await t.post(`${url}/review`, { business: BUSINESS, submit: true, proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie);
  await t.accounts.decide(owner.org, true, null, "boss@recievr.example", "10.9.9.9");
  assert.equal((await t.get(`${url}/limits`, owner.cookie)).json().level, null, "approval alone adds none");
  // an owner of Recievr wants a closer look, and caps it
  assert.ok(!("refused" in (await t.accounts.setLevel(owner.org, "basic", {}, "boss@recievr.example", "10.9.9.9"))));
  const made = async (name: string) => {
    const r = await t.post(`${url}/projects`, { name, domain: "northwind.example", webhookUrl: "https://northwind.example/hooks", allowedOrigins: ["https://northwind.example"], chain: "arbitrum", symbol: "USDC", address: ADDR, singleAddress: true, proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie);
    assert.equal(r.statusCode, 201, r.body);
    return r.json() as { project: { id: string }; apiKey: string };
  };
  const a = await made("Shop");
  const b = await made("App");
  const ma = await t.h.engine.merchant(a.project.id);
  assert.deepEqual(ma.limits, { perCheckoutCents: 100_000, monthlyCents: 500_000, group: [a.project.id, b.project.id].sort() }, "the first project learns of the second");
  // one business, one month: the two projects share it
  await t.h.engine.createSession(a.apiKey, { amount_cents: 100_000, reference: "order-1" }, "lvl-a-000001");
  await assert.rejects(t.h.engine.createSession(b.apiKey, { amount_cents: 100_001, reference: "order-2" }, "lvl-b-000001"), /at most \$1,000/);
  const seen = (await t.get(`${url}/limits`, owner.cookie)).json();
  assert.deepEqual(seen, { level: { tier: "basic", perCheckoutCents: 100_000, monthlyCents: 500_000 }, usedCents: 100_000, raise: null });

  // asking for more: a passkey touch, a real reason, and a developer can't
  assert.equal((await t.post(`${url}/limits/raise`, { monthlyCents: 2_000_000, note: "more", proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie)).statusCode, 400);
  const dev = await t.join(owner, "dev@northwind.example", "developer");
  assert.equal((await t.post(`${url}/limits/raise`, { monthlyCents: 2_000_000, note: "We sell audio gear online.", proof: await t.proof(dev.cookie, dev.pk) }, dev.cookie)).statusCode, 403);
  const asked = await t.post(`${url}/limits/raise`, { monthlyCents: 2_000_000, note: "We sell audio gear online.", proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie);
  assert.equal(asked.statusCode, 200, asked.body);
  assert.equal((await t.get(`${url}/limits`, owner.cookie)).json().raise.monthlyCents, 2_000_000);
  assert.ok(t.mail.some((m) => m.subject === "We have your request for higher limits"));

  // Recievr's owner raises the level: enhanced needs sane numbers; the request is cleared
  assert.ok("refused" in (await t.accounts.setLevel(owner.org, "enhanced", { perCheckoutCents: 900_000, monthlyCents: 100 }, "boss@recievr.example", "10.9.9.9")));
  const up = await t.accounts.setLevel(owner.org, "verified", {}, "boss@recievr.example", "10.9.9.9");
  assert.ok(!("refused" in up));
  if ("org" in up) assert.equal(up.org.raise, undefined);
  assert.equal((await t.get(`${url}/limits`, owner.cookie)).json().level.monthlyCents, 5_000_000);
  assert.ok(t.mail.some((m) => m.subject === "Your limits have changed" && /\$10,000 in one payment/.test(m.text)));
});

/* ---------- payment links and invoices ---------- */

test("payment links: made from the dashboard, opened from the public address, turned off; a developer can't see another business's", async () => {
  const t = await setup();
  const owner = await t.signup("ada@northwind.example");
  const p = await t.newProject(owner);
  const url = `/app/api/orgs/${owner.org}/projects/${p.project.id}/links`;
  const made = await t.post(url, { amountCents: 2_500, label: "Studio tote bag" }, owner.cookie);
  assert.equal(made.statusCode, 201, made.body);
  const link = made.json().link as { id: string; url: string; active: boolean };
  assert.match(link.id, /^plinkt_/, "a test link says so, so the gateway sends it to the sandbox");
  assert.equal((await t.get(url, owner.cookie)).json().links.length, 1);

  const open = await t.h.app.inject({ method: "GET", url: `/l/${link.id}`, remoteAddress: "10.1.1.1" });
  assert.equal(open.statusCode, 303);
  assert.match(String(open.headers.location), /\?session=sess_[^#]+#cs_test_/);

  const off = await t.post(`${url}/${link.id}/active`, { active: false }, owner.cookie);
  assert.equal(off.json().link.active, false);
  const closed = await t.h.app.inject({ method: "GET", url: `/l/${link.id}`, remoteAddress: "10.1.1.1" });
  assert.equal(closed.statusCode, 404);
  assert.match(closed.body, /isn't active/);

  // another business can't reach it through its own project path
  const other = await t.signup("eve@other.example");
  assert.equal((await t.get(`/app/api/orgs/${other.org}/projects/${p.project.id}/links`, other.cookie)).statusCode, 404);
});

test("a link where the customer chooses asks for the amount on a page with no script, and refuses one out of range", async () => {
  const t = await setup();
  const owner = await t.signup("ada@northwind.example");
  const p = await t.newProject(owner);
  const url = `/app/api/orgs/${owner.org}/projects/${p.project.id}/links`;
  const made = await t.post(url, { label: "Support <the> studio", custom: { minCents: 300, maxCents: 50_000 } }, owner.cookie);
  assert.equal(made.statusCode, 201, made.body);
  const id = made.json().link.id as string;
  const form = await t.h.app.inject({ method: "GET", url: `/l/${id}`, remoteAddress: "10.1.1.1" });
  assert.equal(form.statusCode, 200);
  assert.match(form.body, /Choose an amount from \$3 to \$500/);
  assert.match(form.body, /Support &#60;the&#62; studio/, "the name is escaped");
  assert.doesNotMatch(form.body, /<script/i);
  const csp = String(form.headers["content-security-policy"]);
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /form-action 'self'/);
  assert.doesNotMatch(csp, /script-src/);
  const low = await t.h.app.inject({ method: "GET", url: `/l/${id}?amount=2.99`, remoteAddress: "10.1.1.1" });
  assert.equal(low.statusCode, 400);
  assert.match(low.body, /Enter an amount from \$3 to \$500/);
  for (const bad of ["abc", "1e5", "-5", "12.345"]) assert.equal((await t.h.app.inject({ method: "GET", url: `/l/${id}?amount=${encodeURIComponent(bad)}`, remoteAddress: "10.1.1.1" })).statusCode, 400, bad);
  const go = await t.h.app.inject({ method: "GET", url: `/l/${id}?amount=${encodeURIComponent("$25.50")}`, remoteAddress: "10.1.1.1" });
  assert.equal(go.statusCode, 303);
  assert.match(String(go.headers.location), /\?session=sess_/);
});

test("an invoice with lines can be emailed to a customer, at most 3 a day to one address", async () => {
  const t = await setup();
  const owner = await t.signup("ada@northwind.example");
  const p = await t.newProject(owner);
  const url = `/app/api/orgs/${owner.org}/projects/${p.project.id}/links`;
  assert.equal((await t.post(url, { label: "Tote", amountCents: 2_500, sendTo: "sam@customer.example" }, owner.cookie)).statusCode, 400, "only an invoice is emailed");
  const before = t.mail.length;
  const made = await t.post(url, { label: "Order 77", once: true, reference: "inv-77", items: [{ label: "Headphones", quantity: 2, unitCents: 12_000 }, { label: "Cable", quantity: 1, unitCents: 450 }], sendTo: "sam@customer.example" }, owner.cookie);
  assert.equal(made.statusCode, 201, made.body);
  assert.deepEqual(made.json().emailed, { sent: true });
  assert.equal(made.json().link.amountCents, 24_450);
  await new Promise((r) => setTimeout(r, 10));
  const mail = t.mail.slice(before).find((m) => m.to.includes("sam@customer.example"));
  assert.ok(mail, "the customer gets the invoice");
  assert.match(mail.subject, /^Invoice from .+: \$244\.50$/);
  assert.match(mail.text, /Headphones x 2: \$240\.00/);
  assert.match(mail.text, new RegExp(`/l/${made.json().link.id}`));
  assert.match(mail.text, /never asks for your password or recovery words/);
  for (let i = 0; i < 2; i++) assert.equal((await t.post(url, { label: `Order ${80 + i}`, once: true, amountCents: 1_000, sendTo: "sam@customer.example" }, owner.cookie)).json().emailed.sent, true);
  const fourth = await t.post(url, { label: "Order 90", once: true, amountCents: 1_000, sendTo: "SAM@customer.example" }, owner.cookie);
  assert.equal(fourth.statusCode, 201, "the invoice is still made");
  assert.equal(fourth.json().emailed.sent, false);
  assert.match(fourth.json().emailed.error, /3 invoices today/);
});

test("a person Recievr pauses can't sign in or act, and their sessions end at once", async () => {
  const t = await setup();
  const owner = await t.signup("ada@northwind.example");
  const id = (await t.store.byEmail("ada@northwind.example"))!.id;
  assert.equal((await t.get("/app/api/me", owner.cookie)).statusCode, 200);
  assert.ok("refused" in (await t.accounts.setSuspended(id, true, null, "boss@recievr.example", "10.9.9.9")), "a reason is needed");
  await t.accounts.setSuspended(id, true, "Fraud report", "boss@recievr.example", "10.9.9.9");
  assert.equal((await t.get("/app/api/me", owner.cookie)).statusCode, 401, "the session is gone");
  const again = await t.login(owner.pk, "ada@northwind.example");
  assert.equal(again.statusCode, 403);
  assert.match(again.body, /paused/);
  await t.accounts.setSuspended(id, false, null, "boss@recievr.example", "10.9.9.9");
  assert.equal((await t.login(owner.pk, "ada@northwind.example")).statusCode, 200);
});

test("webhook log: a developer sees each update and how it went, and can send one again; another business can't", async () => {
  const t = await setup();
  const owner = await t.signup("ada@northwind.example");
  const p = await t.newProject(owner);
  const now = new Date();
  await t.h.store.appendOutbox([{ id: "evt_abcdefabcdef01", merchantId: p.project.id, event: { id: "evt_abcdefabcdef01", type: "checkout.session.completed", created: Math.floor(now.getTime() / 1000), livemode: false, data: { session_id: "sess_x" } }, attempts: 9, nextAt: now, status: "dead", lastError: "timeout" }]);
  const url = `/app/api/orgs/${owner.org}/projects/${p.project.id}/webhooks`;
  const log = (await t.get(url, owner.cookie)).json().deliveries as { id: string; status: string; problem: string }[];
  assert.equal(log.length, 1);
  assert.equal(log[0]!.status, "dead");
  assert.match(log[0]!.problem, /didn't answer/);
  assert.equal((await t.post(`${url}/evt_abcdefabcdef01/resend`, {}, owner.cookie)).statusCode, 200);
  assert.equal((await t.get(url, owner.cookie)).json().deliveries[0].status, "pending");
  const other = await t.signup("eve@other.example");
  assert.equal((await t.post(`/app/api/orgs/${other.org}/projects/${p.project.id}/webhooks/evt_abcdefabcdef01/resend`, {}, other.cookie)).statusCode, 404);
});

test("payments: the full list and one payment's record for checking it; another business can't read either", async () => {
  const t = await setup();
  const owner = await t.signup("ada@northwind.example");
  const p = await t.newProject(owner);
  const made = await t.h.engine.createSession(p.apiKey, { amount_cents: 4900, reference: "order-1001" }, "k-order-1001");
  const base = `/app/api/orgs/${owner.org}/projects/${p.project.id}/payments`;
  const list = (await t.get(base, owner.cookie)).json().payments as { id: string; reference: string; amountCents: number; state: string }[];
  assert.equal(list.length, 1);
  assert.equal(list[0]!.reference, "order-1001");
  assert.equal(list[0]!.amountCents, 4900);
  const one = (await t.get(`${base}/${made.id}`, owner.cookie)).json().payment;
  assert.equal(one.reference, "order-1001");
  assert.equal(one.priceCents, 4900);
  assert.equal(one.history[0].event, "created");
  assert.deepEqual(one.deposits, []);
  const other = await t.signup("eve@other.example");
  assert.equal((await t.get(`/app/api/orgs/${other.org}/projects/${p.project.id}/payments/${made.id}`, other.cookie)).statusCode, 404);
  const q = await t.newProject(other);
  assert.equal((await t.get(`/app/api/orgs/${other.org}/projects/${q.project.id}/payments/${made.id}`, other.cookie)).statusCode, 404, "a payment from another business reads as not found");
});

test("API request log and limited keys: calls show up without bodies or keys, a limited key can be turned off, another business can't see either", async () => {
  const t = await setup();
  const owner = await t.signup("ada@northwind.example");
  const p = await t.newProject(owner);
  const base = `/app/api/orgs/${owner.org}/projects/${p.project.id}`;
  const made = await t.post(`${base}/restricted-keys`, { label: "plugin", scopes: ["sessions:read"], proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie);
  assert.equal(made.statusCode, 200);
  const limited = made.json() as { key: string; key_id: string };
  const ok = await t.h.app.inject({ method: "POST", url: "/v1/sessions?secret=nope", headers: { authorization: `Bearer ${p.apiKey}`, "idempotency-key": "request-log-1" }, payload: { amount_cents: 1_000, reference: "order-77" } });
  assert.equal(ok.statusCode, 201, ok.body);
  const refused = await t.h.app.inject({ method: "POST", url: "/v1/sessions", headers: { authorization: `Bearer ${limited.key}`, "idempotency-key": "request-log-2" }, payload: { amount_cents: 1_000, reference: "order-78" } });
  assert.equal(refused.statusCode, 403);
  await t.h.app.inject({ method: "GET", url: "/v1/balance", headers: { authorization: "Bearer rcsk_test_AAAAAAAAAAAA_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" } });
  await new Promise((r) => setTimeout(r, 50));
  const log = (await t.get(`${base}/requests`, owner.cookie)).json().requests as { method: string; path: string; status: number; key: { kind: string; keyId: string } }[];
  assert.equal(log.length, 2, "a call with a key that doesn't work leaves no trace");
  assert.deepEqual(log.map((r) => [r.method, r.path, r.status, r.key.kind]), [["POST", "/v1/sessions", 403, "restricted"], ["POST", "/v1/sessions", 201, "secret"]]);
  assert.ok(!JSON.stringify(log).includes("order-77") && !JSON.stringify(log).includes("secret=nope"), "no bodies or query strings");
  const other = await t.signup("eve@other.example");
  assert.equal((await t.get(`/app/api/orgs/${other.org}/projects/${p.project.id}/requests`, other.cookie)).statusCode, 404);
  assert.equal((await t.post(`${base}/restricted-keys/revoke`, { keyId: limited.key_id }, owner.cookie)).statusCode, 400, "no proof, no change");
  const off = await t.post(`${base}/restricted-keys/revoke`, { keyId: limited.key_id, proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie);
  assert.equal(off.statusCode, 200);
  assert.equal(off.json().project.restrictedKeys[0].revoked, true);
  const after = await t.h.app.inject({ method: "GET", url: `/v1/sessions/${(ok.json() as { id: string }).id}`, headers: { authorization: `Bearer ${limited.key}` } });
  assert.equal(after.statusCode, 401);
});

test("webhook settings: pick the updates, a sample of each in test mode only, a new signing secret with a passkey touch", async () => {
  const t = await setup();
  const owner = await t.signup("ada@northwind.example");
  const p = await t.newProject(owner);
  const base = `/app/api/orgs/${owner.org}/projects/${p.project.id}/webhook`;
  assert.equal((await t.post(`${base}/events`, { events: ["checkout.session.completed"] }, owner.cookie)).statusCode, 400, "no proof, no change");
  const saved = await t.post(`${base}/events`, { events: ["checkout.session.completed", "payout.sent"], proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie);
  assert.equal(saved.statusCode, 200);
  assert.deepEqual(saved.json().project.webhookEvents, ["checkout.session.completed", "payout.sent"]);
  const sample = await t.post(`${base}/sample`, { type: "checkout.session.underpaid" }, owner.cookie);
  assert.equal(sample.statusCode, 200);
  assert.equal(sample.json().delivered, true);
  assert.equal((await t.post(`${base}/sample`, { type: "webhook.test" }, owner.cookie)).statusCode, 400);
  const log = (await t.get(`/app/api/orgs/${owner.org}/projects/${p.project.id}/webhooks`, owner.cookie)).json().deliveries as { type: string; sample: boolean }[];
  assert.deepEqual([log[0]!.type, log[0]!.sample], ["checkout.session.underpaid", true]);
  assert.equal((await t.post(`${base}/secret`, {}, owner.cookie)).statusCode, 400);
  const sec = await t.post(`${base}/secret`, { proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie);
  assert.match(sec.json().webhookSecret, /^whsec_/);
  assert.ok(sec.json().project.webhookSecretChangedAt);
  const other = await t.signup("eve@other.example");
  assert.equal((await t.post(`/app/api/orgs/${other.org}/projects/${p.project.id}/webhook/sample`, { type: "payout.sent" }, other.cookie)).statusCode, 404);
});

test("webhook samples are refused on the live server, so a made-up payment never reaches a live shop", async () => {
  const t = await setup("live");
  const owner = await t.signup("ada@northwind.example");
  const made = await t.post(`/app/api/orgs/${owner.org}/projects`, { name: "Northwind", domain: "northwind.example", webhookUrl: "https://northwind.example/hooks", allowedOrigins: ["https://northwind.example"], chain: "arbitrum", symbol: "USDC", address: ADDR, singleAddress: true, proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie);
  assert.equal(made.statusCode, 201, made.body);
  const p = made.json() as { project: { id: string } };
  const r = await t.post(`/app/api/orgs/${owner.org}/projects/${p.project.id}/webhook/sample`, { type: "checkout.session.completed" }, owner.cookie);
  assert.equal(r.statusCode, 403);
  assert.match(r.body, /test mode only/);
});

test("refunds and customers: a customer sent with the checkout, a refund started and checked with a passkey touch; another business can't", async () => {
  const t = await setup();
  const owner = await t.signup("ada@northwind.example");
  const p = await t.newProject(owner);
  const made = await t.h.app.inject({ method: "POST", url: "/v1/sessions", headers: { authorization: `Bearer ${p.apiKey}`, "idempotency-key": "refund-order-1" }, payload: { amount_cents: 4_900, reference: "order-1", customer: { id: "cus_1", email: "grace@example.com", name: "Grace" } } });
  assert.equal(made.statusCode, 201, made.body);
  const sid = (made.json() as { id: string }).id;
  const sim = await t.h.app.inject({ method: "POST", url: `/v1/test/sessions/${sid}/simulate`, headers: { authorization: `Bearer ${p.apiKey}` }, payload: { outcome: "paid" } });
  assert.equal(sim.json().state, "settled");
  assert.deepEqual(sim.json().customer, { id: "cus_1", email: "grace@example.com", name: "Grace" });
  const base = `/app/api/orgs/${owner.org}/projects/${p.project.id}`;
  const list = (await t.get(`${base}/payments`, owner.cookie)).json().payments as { customer: { email: string }; feeCents: number; settledAt: string | null }[];
  assert.equal(list[0]!.customer.email, "grace@example.com");
  assert.equal(list[0]!.feeCents, t.h.engine.feeOf({ amountCents: 4_900 }), "the statement's fee is the payout's own fee rule");
  assert.ok(list[0]!.settledAt, "and the day it was paid");
  const to = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
  assert.equal((await t.post(`${base}/refunds`, { sessionId: sid, amountCents: 1_000, to }, owner.cookie)).statusCode, 400, "no proof, no refund");
  const started = await t.post(`${base}/refunds`, { sessionId: sid, amountCents: 1_000, to, proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie);
  assert.equal(started.statusCode, 200, started.body);
  const refund = started.json().refund as { id: string; amount: string; symbol: string; status: string };
  assert.deepEqual([refund.amount, refund.symbol, refund.status], ["10000000", "USDC", "waiting"]);
  const other = await t.signup("eve@other.example");
  assert.equal((await t.post(`/app/api/orgs/${other.org}/projects/${p.project.id}/refunds`, { sessionId: sid, amountCents: 1_000, to, proof: await t.proof(other.cookie, other.pk) }, other.cookie)).statusCode, 404);
  const ok = await t.post(`${base}/refunds/confirm`, { sessionId: sid, refundId: refund.id, txHash: "0x" + "cd".repeat(32), proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie);
  assert.equal(ok.json().status, "confirmed", "the sandbox has no network, so a well-formed ID stands in");
  const one = (await t.get(`${base}/payments/${sid}`, owner.cookie)).json().payment;
  assert.equal(one.refundedCents, 1_000);
  assert.equal(one.refundable, 3_900);
  assert.equal(one.refunds[0].status, "confirmed");
  assert.equal(one.customer.name, "Grace");
  // A refund link: no address typed by the business; the customer gives theirs, twice, on a small page with no script.
  const asked = await t.post(`${base}/refunds`, { sessionId: sid, amountCents: 500, proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie);
  assert.equal(asked.statusCode, 200, asked.body);
  assert.equal(asked.json().refund.status, "asking");
  const link = new URL(String(asked.json().askUrl), "https://pay.example").pathname;
  assert.match(link, /^\/r\/sess_/);
  assert.equal((await t.post(`${base}/refunds/link`, { sessionId: sid, refundId: asked.json().refund.id, proof: await t.proof(other.cookie, other.pk) }, other.cookie)).statusCode, 404, "another business can't get the link");
  const pageRes = await t.h.app.inject({ method: "GET", url: link });
  assert.equal(pageRes.statusCode, 200);
  assert.match(pageRes.body, /Refund from Northwind/);
  assert.match(pageRes.body, /\$5 back to you, in USDC on Arbitrum/);
  assert.doesNotMatch(pageRes.body, /order-1|grace@example.com|<script/i, "nothing about the order, and no script");
  assert.match(String(pageRes.headers["content-security-policy"]), /default-src 'none'/);
  assert.equal(pageRes.headers["x-robots-tag"], "noindex, nofollow, noarchive");
  const post = (address: string, again: string) => t.h.app.inject({ method: "POST", url: link, headers: { "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams({ address, again }).toString() });
  const mismatch = await post(to, to.slice(0, -1) + "0");
  assert.equal(mismatch.statusCode, 400);
  assert.match(mismatch.body, /aren&#39;t the same|aren't the same/);
  const wrong = await post("TJCnKsPa7y5okkXvQAidZBzqx3QyQ6sxMW", "TJCnKsPa7y5okkXvQAidZBzqx3QyQ6sxMW");
  assert.equal(wrong.statusCode, 400);
  const given = await post(to, to);
  assert.equal(given.statusCode, 200, given.body);
  assert.match(given.body, new RegExp(to.toLowerCase()));
  assert.equal((await post(to, to)).statusCode, 410, "a link answers once");
  assert.equal((await t.h.app.inject({ method: "GET", url: link.slice(0, -2) + "zz" })).statusCode, 404, "an altered link gets nowhere");
  const now = (await t.get(`${base}/payments/${sid}`, owner.cookie)).json().payment.refunds.find((x: { id: string }) => x.id === asked.json().refund.id);
  assert.deepEqual([now.status, now.to], ["waiting", to.toLowerCase()], "the business now sends it as usual");
});

test("email alerts: payments and problems reach the people who chose them, each on their own, and a failing webhook mails once an hour", async () => {
  const t = await setup("live");
  const owner = await t.signup("ada@northwind.example");
  const made = await t.post(`/app/api/orgs/${owner.org}/projects`, { name: "Northwind", domain: "northwind.example", webhookUrl: "https://northwind.example/hooks", allowedOrigins: ["https://northwind.example"], chain: "arbitrum", symbol: "USDC", address: ADDR, singleAddress: true, proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie);
  const pid = (made.json() as { project: { id: string } }).project.id;
  const sent: { to: string[]; subject: string; text: string }[] = [];
  let clock = Date.now();
  const alerts = new MerchantAlerts(t.store, { send: async (to, subject, text) => void sent.push({ to, subject, text }) }, { appOrigin: "https://app.recievr.test", live: true, projectName: async () => "Northwind", now: () => clock });
  assert.deepEqual((await t.get(`/app/api/orgs/${owner.org}/alerts`, owner.cookie)).json().alerts, { paid: true, attention: true, webhooks: true }, "an owner hears about everything until they choose");

  await alerts.event(pid, "checkout.session.completed", { session_id: "sess_abcdefgh01", reference: "order-1", amount_cents: 4_900 });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0]!.to, ["ada@northwind.example"]);
  assert.equal(sent[0]!.subject, "Paid: $49.00");
  assert.match(sent[0]!.text, /Northwind: Order order-1 is paid in full[\s\S]*https:\/\/app\.recievr\.test\/#\/payments\//);
  assert.doesNotMatch(sent[0]!.text, /checkout\.session|—/, "plain words, no internal names or em dashes");
  await alerts.event(pid, "checkout.session.completed", { session_id: "sample_sess_0001", reference: "sample-order-0001", amount_cents: 4_900, sample: true });
  assert.equal(sent.length, 1, "samples never mail anyone");

  assert.equal((await t.post(`/app/api/orgs/${owner.org}/alerts`, { paid: false, attention: true, webhooks: true }, owner.cookie)).statusCode, 200);
  await alerts.event(pid, "checkout.session.completed", { session_id: "sess_abcdefgh02", reference: "order-2", amount_cents: 1_000 });
  assert.equal(sent.length, 1, "turned off, so no email");
  await alerts.event(pid, "checkout.session.underpaid", { session_id: "sess_abcdefgh03", reference: "order-3", shortfall_cents: 250 });
  assert.equal(sent.at(-1)!.subject, "A customer paid too little");
  assert.match(sent.at(-1)!.text, /short by \$2\.50/);

  await alerts.webhookGaveUp(pid);
  await alerts.webhookGaveUp(pid);
  assert.equal(sent.filter((m) => m.subject === "Your server isn't taking updates").length, 1, "once an hour at most");
  clock += 3_600_001;
  await alerts.webhookGaveUp(pid);
  assert.equal(sent.filter((m) => m.subject === "Your server isn't taking updates").length, 2);

  // A new payout address: always told, even with every email turned off, since it could redirect the money.
  assert.equal((await t.post(`/app/api/orgs/${owner.org}/alerts`, { paid: false, attention: false, webhooks: false }, owner.cookie)).statusCode, 200);
  await alerts.event(pid, "project.payout_address_changed", { chain: "bitcoin", new_address: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", usable_from: new Date(Date.now() + 86_400_000).toISOString() });
  const notice = sent.at(-1)!;
  assert.equal(notice.subject, "A new payout address was added");
  assert.deepEqual(notice.to, ["ada@northwind.example"]);
  assert.match(notice.text, /bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4[\s\S]*If you didn't expect this/);
  assert.doesNotMatch(notice.text, /payout_address|—/, "plain words, no internal names or em dashes");

  const quiet = new MerchantAlerts(t.store, { send: async (to, subject, text) => void sent.push({ to, subject, text }) }, { appOrigin: "x", live: false, projectName: async () => "N" });
  const before = sent.length;
  await quiet.event(pid, "checkout.session.underpaid", { session_id: "s", reference: "r", shortfall_cents: 1 });
  assert.equal(sent.length, before, "test mode sends nothing");
});

/* ---------- the till ---------- */

test("the till: a cashier takes a sale and follows it, but can't change anything else; a viewer can't take one", async () => {
  const t = await setup();
  const owner = await t.signup("ada@northwind.example");
  const p = await t.newProject(owner);
  const cashier = await t.join(owner, "cam@northwind.example", "cashier");
  const viewer = await t.join(owner, "vic@northwind.example", "viewer");
  const till = `/app/api/orgs/${owner.org}/projects/${p.project.id}/till`;

  const sale = await t.post(till, { amountCents: 1_250, note: "Table <4>" }, cashier.cookie);
  assert.equal(sale.statusCode, 201, sale.body);
  const s = sale.json().sale as { id: string; checkout_url: string; amountCents: number; merchantName: string };
  assert.equal(s.amountCents, 1_250);
  assert.equal(s.merchantName, "Northwind");
  assert.match(s.checkout_url, /\?session=sess_[^#]+#cs_test_/);
  const st = await t.get(`${till}/${s.id}`, cashier.cookie);
  assert.equal(st.statusCode, 200, st.body);
  assert.equal(st.json().sale.state, "waiting");
  // The note was cleaned before it became the payment's reference.
  const session = await t.h.engine.session(s.id);
  assert.equal(session?.reference, "Till: Table 4");

  for (const amountCents of [99, 1.5, 100_000_001]) assert.equal((await t.post(till, { amountCents }, cashier.cookie)).statusCode, 400, String(amountCents));
  assert.equal((await t.post(till, { amountCents: 500 }, viewer.cookie)).statusCode, 403, "a viewer can look but not charge");
  // A cashier can't change the project, see keys, or invite anyone.
  assert.equal((await t.post(`/app/api/orgs/${owner.org}/projects/${p.project.id}/links`, { amountCents: 2_500, label: "Tote" }, cashier.cookie)).statusCode, 403);
  const invite = await t.post(`/app/api/orgs/${owner.org}/invites`, { email: "x@northwind.example", role: "admin", proof: await t.proof(cashier.cookie, cashier.pk) }, cashier.cookie);
  assert.equal(invite.statusCode, 403, invite.body);

  // A checkout that wasn't taken at the till, or belongs to another business, isn't found here.
  const other = await t.signup("eve@other.example");
  const theirs = await t.newProject(other);
  const otherSale = (await t.post(`/app/api/orgs/${other.org}/projects/${theirs.project.id}/till`, { amountCents: 700 }, other.cookie)).json().sale.id as string;
  assert.equal((await t.get(`${till}/${otherSale}`, cashier.cookie)).statusCode, 404);
  assert.equal((await t.get(`/app/api/orgs/${other.org}/projects/${p.project.id}/till`, other.cookie)).statusCode, 404);
});

/* ---------- billing plans ---------- */

test("billing plans: made from the dashboard, the job emails each invoice once, and a stopped plan sends no more", async () => {
  const t = await setup();
  const owner = await t.signup("ada@northwind.example");
  const p = await t.newProject(owner);
  const url = `/app/api/orgs/${owner.org}/projects/${p.project.id}/plans`;
  const bad = await t.post(url, { label: "Retainer", amountCents: 50_000, every: "fortnight", customer: "pat@client.example" }, owner.cookie);
  assert.equal(bad.statusCode, 400);
  const made = await t.post(url, { label: "Retainer", items: [{ label: "Support hours", quantity: 10, unitCents: 5_000 }], every: "month", customer: "pat@client.example", dueDays: 14 }, owner.cookie);
  assert.equal(made.statusCode, 201, made.body);
  const plan = made.json().plan as { id: string; amountCents: number };
  assert.equal(plan.amountCents, 50_000);

  const r = await runBillingJob(t.h.engine, t.accounts, "https://pay.recievr.example/");
  assert.deepEqual(r, { issued: 1, emailed: 1, paid: 0, overdue: 0, reminded: 0 });
  const mail = t.mail.filter((m) => m.to.includes("pat@client.example"));
  assert.equal(mail.length, 1);
  assert.match(mail[0]!.subject, /^Invoice 1 from Northwind: \$500\.00$/);
  assert.match(mail[0]!.text, /invoice 1 of your monthly plan/);
  assert.match(mail[0]!.text, /Support hours x 10: \$500\.00/);
  assert.match(mail[0]!.text, /Pay it here: https:\/\/pay\.recievr\.example\/l\/plinkt_/);
  assert.doesNotMatch(mail[0]!.text, /\u2014/, "no em dashes");
  assert.deepEqual(await runBillingJob(t.h.engine, t.accounts, "https://pay.recievr.example"), { issued: 0, emailed: 0, paid: 0, overdue: 0, reminded: 0 });

  const listed = (await t.get(url, owner.cookie)).json().plans as { invoices: { number: number; state: string }[] }[];
  assert.deepEqual(listed[0]?.invoices.map((i) => [i.number, i.state]), [[1, "open"]]);

  const stop = await t.post(`${url}/${plan.id}/cancel`, {}, owner.cookie);
  assert.equal(stop.statusCode, 200, stop.body);
  assert.equal(stop.json().plan.active, false);

  // A viewer can see plans but not make or stop one; another business can't reach them.
  const viewer = await t.join(owner, "vic@northwind.example", "viewer");
  assert.equal((await t.get(url, viewer.cookie)).statusCode, 200);
  assert.equal((await t.post(url, { label: "X", amountCents: 500, every: "week", customer: "pat@client.example" }, viewer.cookie)).statusCode, 403);
  const other = await t.signup("eve@other.example");
  assert.equal((await t.get(`/app/api/orgs/${other.org}/projects/${p.project.id}/plans`, other.cookie)).statusCode, 404);
});

test("an emailed invoice with a due date reminds the customer until it's stopped, by them or by the shop", async () => {
  const t = await setup();
  const owner = await t.signup("ivy@northwind.example");
  const p = await t.newProject(owner);
  const url = `/app/api/orgs/${owner.org}/projects/${p.project.id}/links`;
  const now = (await t.h.engine.merchant(p.project.id)).createdAt ?? new Date();
  const due = new Date(now.getTime() + 10 * 86_400_000);
  const make = async (label: string) => {
    const r = await t.post(url, { label, amountCents: 24_000, once: true, sendTo: "pat@client.example", dueAt: due.toISOString() }, owner.cookie);
    assert.equal(r.statusCode, 201, r.body);
    return r.json().link as { id: string; bill: { to: string } };
  };
  const [a, b] = [await make("Logo"), await make("Website")];
  assert.equal(a.bill.to, "pat@client.example");
  assert.match(t.mail.at(-1)!.text, /Due by: /);
  const reminders = () => t.mail.filter((m) => /^Invoice from .* (is|was) due/.test(m.subject));
  t.h.advance(7 * 86_400_000 + 60_000);
  const run = await runBillingJob(t.h.engine, t.accounts, "https://pay.recievr.example/");
  assert.equal(run.reminded, 2);
  assert.match(reminders()[0]!.subject, /^Invoice from Northwind: \$240\.00 is due on \d+ \w+ \d{4}$/);
  assert.match(reminders()[0]!.text, /Stop reminders for this invoice: https:\/\/pay\.recievr\.example\/l\/plinkt_[\w-]+\/reminders/);
  assert.doesNotMatch(reminders()[0]!.text, /\u2014|[a-z]+_[a-z]+@/);

  // Opening the link only asks: a mail scanner that opens it changes nothing.
  assert.equal((await t.h.app.inject({ url: `/l/${a.id}/reminders` })).statusCode, 200);
  assert.equal((await t.h.engine.links(p.project.id)).find((l) => l.id === a.id)!.bill!.ended, undefined);
  const stop = await t.h.app.inject({ method: "POST", url: `/l/${a.id}/reminders`, headers: { "content-type": "application/x-www-form-urlencoded" }, payload: "" });
  assert.equal(stop.statusCode, 200, stop.body);
  assert.match(stop.body, /Reminders stopped/);
  const viewer = await t.join(owner, "val@northwind.example", "viewer");
  assert.equal((await t.post(`${url}/${b.id}/stop-reminders`, {}, viewer.cookie)).statusCode, 403);
  assert.equal((await t.post(`${url}/${b.id}/stop-reminders`, {}, owner.cookie)).json().link.bill.ended, "business");
  t.h.advance(30 * 86_400_000);
  assert.equal((await runBillingJob(t.h.engine, t.accounts, "https://pay.recievr.example/")).reminded, 0);
});

test("an income record: shared by an owner with a passkey touch, opened by anyone with the link, gone when turned off", async () => {
  const t = await setup();
  const owner = await t.signup("ona@northwind.example");
  const p = await t.newProject(owner);
  const url = `/app/api/orgs/${owner.org}/projects/${p.project.id}/income-shares`;
  const body = { label: "Bank", months: 12, days: 30 };
  assert.equal((await t.post(url, { ...body, proof: "x".repeat(20) }, owner.cookie)).statusCode, 403);
  const viewer = await t.join(owner, "vee@northwind.example", "viewer");
  assert.equal((await t.get(url, viewer.cookie)).statusCode, 403);
  const made = await t.post(url, { ...body, proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie);
  assert.equal(made.statusCode, 201, made.body);
  const { id, url: link } = made.json().share as { id: string; url: string };
  assert.equal("secret" in made.json().share, false);
  const path = new URL(link).pathname;
  const page = await t.h.app.inject({ url: path });
  assert.equal(page.statusCode, 200, page.body);
  assert.match(page.body, /Test record/);
  assert.equal((page.body.match(/<tr>/g) ?? []).length, 13, "twelve months and the heading, empty ones included");
  assert.equal((await t.post(`${url}/${id}/off`, {}, owner.cookie)).statusCode, 200);
  assert.equal((await t.h.app.inject({ url: path })).statusCode, 404);
});

test("payout networks: added after confirming it's them, listed with when they start, and taken off again", async () => {
  const t = await setup();
  const owner = await t.signup("ne@northwind.example");
  const p = await t.newProject(owner);
  const url = `/app/api/orgs/${owner.org}/projects/${p.project.id}/network-payouts`;
  const main = (p.project as unknown as { settlement: { chain: string } }).settlement.chain;
  const other = main === "base" ? "arbitrum" : "base";
  assert.equal((await t.post(url, { chains: [other], address: ADDR, proof: "x".repeat(20) }, owner.cookie)).statusCode, 403);
  assert.equal((await t.post(url, { chains: ["tron"], address: ADDR, proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie)).statusCode, 400);
  assert.equal((await t.post(url, { chains: [main], address: ADDR, proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie)).statusCode, 400);
  const ok = await t.post(url, { chains: [other, "polygon"], address: ADDR, proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie);
  assert.equal(ok.statusCode, 200, ok.body);
  const list = ok.json().networkPayouts as { chain: string; address: string | null; usableFrom: string | null }[];
  assert.ok(!list.some((n) => n.chain === main));
  assert.deepEqual(list.filter((n) => n.address).map((n) => n.chain).sort(), [other, "polygon"].sort());
  assert.ok(list.filter((n) => n.address).every((n) => n.usableFrom));
  const off = await t.post(`${url}/remove`, { chain: "polygon", proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie);
  assert.deepEqual(off.json().networkPayouts.filter((n: { address: string | null }) => n.address).map((n: { chain: string }) => n.chain), [other]);
  const stranger = await t.signup("eve2@elsewhere.example", "10.9.0.1");
  assert.equal((await t.post(url, { chains: [other], address: ADDR, proof: await t.proof(stranger.cookie, stranger.pk) }, stranger.cookie)).statusCode, 404);
});

test("a Bitcoin payout address: owners set it after confirming it's them, it's checked, and it waits 24 hours", async () => {
  const t = await setup();
  const owner = await t.signup("bo@northwind.example");
  const p = await t.newProject(owner);
  const url = `/app/api/orgs/${owner.org}/projects/${p.project.id}/coin-payout`;
  const BTC = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
  // No proof: refused.
  assert.equal((await t.post(url, { chain: "bitcoin", address: BTC, proof: "x".repeat(20) }, owner.cookie)).statusCode, 403);
  // Not a Bitcoin address, or another network: refused.
  assert.equal((await t.post(url, { chain: "bitcoin", address: ADDR, proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie)).statusCode, 400);
  assert.equal((await t.post(url, { chain: "ethereum", address: ADDR, proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie)).statusCode, 400);
  const ok = await t.post(url, { chain: "bitcoin", address: BTC, proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie);
  assert.equal(ok.statusCode, 200, ok.body);
  const set = JSON.parse(ok.body).coinPayouts.bitcoin;
  assert.equal(set.address, BTC);
  assert.ok(new Date(set.usableFrom).getTime() - Date.now() > 23 * 3_600_000, "held for 24 hours");
  // A look-alike of the one already set: refused.
  const like = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5";
  assert.equal((await t.post(url, { chain: "bitcoin", address: like, proof: await t.proof(owner.cookie, owner.pk) }, owner.cookie)).statusCode, 400);
});

test("an invoice in parts: the balance is emailed only once the deposit is paid, and only by the people who make invoices", async () => {
  const t = await setup();
  const owner = await t.signup("dee@northwind.example");
  const p = await t.newProject(owner);
  const url = `/app/api/orgs/${owner.org}/projects/${p.project.id}/links`;
  const made = await t.post(url, { label: "Website", reference: "INV-7", amountCents: 24_000, once: true, sendTo: "pat@client.example", parts: [{ label: "Deposit", amountCents: 6_000 }, { label: "Balance", amountCents: 18_000 }] }, owner.cookie);
  assert.equal(made.statusCode, 201, made.body);
  const l = made.json().link as { id: string; partsTo: string; parts: { state: string }[] };
  assert.equal(l.partsTo, "pat@client.example");
  const mail = t.mail.at(-1)!;
  assert.match(mail.subject, /^Invoice from Northwind: Deposit, \$60\.00$/);
  assert.match(mail.text, /Total: \$240\.00\n\nTo pay now, part 1 of 2: Deposit, \$60\.00/);
  assert.doesNotMatch(mail.text, /\u2014/);

  const next = (cookie: string, body = {}) => t.post(`${url}/${l.id}/next-part`, body, cookie);
  const mails = t.mail.length;
  const early = await next(owner.cookie);
  assert.equal(early.statusCode, 400);
  assert.match(early.json().error.message, /hasn't been paid yet/);
  assert.equal(t.mail.length, mails, "nothing was emailed");

  const opened = await t.h.app.inject({ url: `/l/${l.id}` });
  assert.equal(opened.statusCode, 303);
  const sid = new URL(opened.headers.location as string).searchParams.get("session");
  const sim = await t.h.app.inject({ method: "POST", url: `/v1/test/sessions/${sid}/simulate`, headers: { authorization: `Bearer ${p.apiKey}` }, payload: { outcome: "paid" } });
  assert.equal(sim.statusCode, 200, sim.body);
  const again = await t.h.app.inject({ url: `/l/${l.id}` });
  assert.equal(again.statusCode, 410);
  assert.match(again.body, /This part is paid, thank you/);

  const viewer = await t.join(owner, "vi@northwind.example", "viewer");
  assert.equal((await next(viewer.cookie)).statusCode, 403);
  const other = await t.signup("mal@other.example");
  assert.equal((await t.post(`/app/api/orgs/${other.org}/projects/${p.project.id}/links/${l.id}/next-part`, {}, other.cookie)).statusCode, 404);
  const ok = await next(owner.cookie);
  assert.equal(ok.statusCode, 200, ok.body);
  assert.deepEqual([ok.json().emailed.sent, ok.json().link.partsTo, ok.json().link.parts.map((x: { state: string }) => x.state)], [true, undefined, ["paid", "due"]]);
  assert.match(t.mail.at(-1)!.text, /part 2 of 2: Balance, \$180\.00\nThis is the last part/);
  const bal = await t.h.app.inject({ url: `/l/${l.id}` });
  const v = (await t.h.app.inject({ url: "/v1/checkout", headers: { "x-checkout-token": (bal.headers.location as string).split("#")[1] as string } })).json();
  assert.deepEqual([v.amountCents, v.reference], [18_000, "INV-7 part 2 of 2"]);
});

test("a sale page: photos, the shop's look and the price to anyone; the buyer's address only to the business, once paid", async () => {
  const t = await setup();
  const owner = await t.signup("sade@northwind.example");
  const p = await t.newProject(owner);
  const base = `/app/api/orgs/${owner.org}/projects/${p.project.id}`;
  const add = async (data = PHOTO, who = owner) => t.post(`${base}/images`, { data }, who.cookie);
  assert.equal((await add(PNG)).statusCode, 400, "only a clean JPEG");
  const [photo, logo] = [(await add()).json().id as string, (await add()).json().id as string];
  assert.match(photo, /^imgt_/);

  const viewer = await t.join(owner, "vic@northwind.example", "viewer");
  assert.equal((await add(PHOTO, viewer)).statusCode, 403);
  assert.equal((await t.get(`${base}/images/${photo}`, viewer.cookie)).statusCode, 200);
  const stranger = await t.signup("eve9@elsewhere.example", "10.9.0.9");
  assert.notEqual((await t.get(`${base}/images/${photo}`, stranger.cookie)).statusCode, 200);

  assert.equal((await t.post(`${base}/profile`, { logo, instagram: "https://evil.example" }, owner.cookie)).statusCode, 400);
  const prof = await t.post(`${base}/profile`, { logo, about: "<b>Hand made</b>", instagram: "@ada.bags" }, owner.cookie);
  assert.deepEqual(prof.json().project.profile, { logo, about: "<b>Hand made</b>", instagram: "ada.bags" });

  const evil = '"><script>alert(1)</script>';
  const made = await t.post(`${base}/links`, { label: `Bag ${evil}`, amountCents: 12_000, page: { description: `Brown ${evil}`, photos: [photo], delivery: true } }, owner.cookie);
  assert.equal(made.statusCode, 201, made.body);
  const link = made.json().link as { id: string };

  // Looking makes nothing, however often a chat app reads it for a preview.
  const view = () => t.h.app.inject({ url: `/l/${link.id}` });
  for (let i = 0; i < 15; i++) assert.equal((await view()).statusCode, 200);
  const page = await view();
  assert.equal((await t.h.engine.recentSessions(p.project.id, 5)).length, 0);
  assert.ok(!page.body.includes("<script") && !page.body.includes("<b>Hand made"), "everything typed is shown as words");
  assert.match(page.body, /\$120/);
  assert.match(page.body, new RegExp(`og:image" content="https://checkout\\.recievr\\.test/img/${photo}`));
  assert.match(page.body, /https:\/\/www\.instagram\.com\/ada\.bags/);
  assert.match(page.body, /Test page/);
  const csp = String(page.headers["content-security-policy"]);
  assert.match(csp, /default-src 'none'; img-src 'self'/);
  assert.doesNotMatch(csp, /script-src/);

  const img = await t.h.app.inject({ url: `/img/${photo}` });
  assert.equal(img.statusCode, 200);
  assert.equal(img.headers["content-type"], "image/jpeg");
  assert.equal(img.headers["x-content-type-options"], "nosniff");
  assert.match(String(img.headers["cache-control"]), /max-age=3600/);
  assert.ok(!img.rawPayload.includes("SecretCam"));

  const buy = (b: Record<string, string>) => t.h.app.inject({ method: "POST", url: `/l/${link.id}/buy`, headers: { "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams(b).toString() });
  const wrong = await buy({ name: `Ada ${evil}`, contact: "call me", address: "12 Marina Road, Lagos" });
  assert.equal(wrong.statusCode, 400);
  assert.match(wrong.body, /phone number or email/);
  assert.match(wrong.body, /12 Marina Road, Lagos/, "what they typed is kept");
  assert.ok(!wrong.body.includes("<script"));
  assert.equal((await buy({ name: "Ada", contact: "ada@x.example", address: "12 Marina Road, Lagos", price: "1" })).statusCode, 400, "nothing but the form's own fields");
  const go = await buy({ name: "Ada Obi", contact: "ada@x.example", address: "12 Marina Road, Lagos" });
  assert.equal(go.statusCode, 303);
  assert.ok(!String(go.headers.location).includes("Marina"));
  const token = String(go.headers.location).split("#")[1] as string;
  const co = await t.h.app.inject({ url: "/v1/checkout", headers: { "x-checkout-token": token } });
  assert.equal(co.statusCode, 200, co.body);
  assert.equal(co.json().merchantLogo, `/img/${logo}`);

  const [s] = await t.h.engine.recentSessions(p.project.id, 1);
  const seen = async () => (await t.get(`${base}/payments/${s!.id}`, owner.cookie)).json().payment.delivery;
  assert.equal(await seen(), null, "not before it's paid");
  const cur = (await t.h.store.getSession(s!.id))!;
  await t.h.store.saveSession({ ...cur.value, state: "paid", history: [...cur.value.history, { at: new Date(), event: "payment_confirmed", state: "paid" }] }, cur.version, []);
  assert.deepEqual(await seen(), { name: "Ada Obi", contact: "ada@x.example", address: "12 Marina Road, Lagos" });

  // Where buyers live is for whoever runs the business or its money, not for everyone who can sign in.
  for (const [email, role, sees] of [["fin@shop.example", "finance", true], ["till@shop.example", "cashier", false], ["look@shop.example", "viewer", false], ["dev@shop.example", "developer", false]] as const) {
    const who = await t.join(owner, email, role);
    const r = (await t.get(`${base}/payments/${s!.id}`, who.cookie)).json().payment;
    assert.equal(!!r.delivery, sees, role);
    assert.equal(r.privateDetails, !sees, role);
    const pulse = await t.get(`/app/api/orgs/${owner.org}/pulse`, who.cookie);
    assert.equal(pulse.json().paid[0].amountCents, 12_000);
    assert.ok(!pulse.body.includes("Marina"));
  }

  // Back at the page after paying: told so, with the way to the receipt. A stranger's browser, or a token from another
  // link, is told nothing.
  const cookie = String(go.headers["set-cookie"]);
  assert.match(cookie, new RegExp(`Path=/l/${link.id}; Max-Age=86400; HttpOnly; SameSite=Lax; Secure$`));
  const back = async (c: string) => (await t.h.app.inject({ url: `/l/${link.id}`, headers: { cookie: c } })).body;
  const mine = await back(cookie.split(";")[0] as string);
  assert.match(mine, /You&#39;ve paid for this\./);
  assert.ok(mine.includes(token) && mine.includes("Buy another") && !mine.includes("Marina"));
  for (const c of ["", `recievr_last=cs_${"A".repeat(43)}`, `recievr_last="><script>`]) assert.ok(!(await back(c)).includes("Buy another"));
  const other = (await t.post(`${base}/links`, { label: "Gift card", amountCents: 2000 }, owner.cookie)).json().link as { id: string };
  const open = (c = "", q = "") => t.h.app.inject({ url: `/l/${other.id}${q}`, headers: c ? { cookie: c } : {} });
  const one = await open(cookie.split(";")[0]);
  assert.equal(one.statusCode, 303);
  assert.ok(!String(one.headers.location).includes(token), "another link's payment isn't this one's");
  const held = String(one.headers["set-cookie"]).split(";")[0] as string;
  assert.equal((await open(held)).headers.location, one.headers.location, "opened twice before paying: one payment, not two");
  const two = (await t.h.engine.recentSessions(p.project.id, 1))[0]!;
  const now2 = (await t.h.store.getSession(two.id))!;
  await t.h.store.saveSession({ ...now2.value, state: "paid" }, now2.version, []);
  const asks = await open(held);
  assert.equal(asks.statusCode, 200);
  assert.match(asks.body, /You&#39;ve paid for this[\s\S]*Pay again/);
  assert.equal((await open(held, "?again=1")).statusCode, 303);

  const edited = await t.post(`${base}/links/${link.id}/page`, { photos: [], description: "Sold with a dust bag" }, owner.cookie);
  assert.equal(edited.statusCode, 200, edited.body);
  assert.match((await view()).body, /dust bag/);
  assert.equal((await t.h.app.inject({ url: `/img/${photo}` })).statusCode, 404, "taken off the page, gone");
  await t.post(`${base}/links/${link.id}/active`, { active: false }, owner.cookie);
  assert.equal((await view()).statusCode, 404);
});

test("a shop with no website: made without one, sells and is paid, and nothing is owed to a server it doesn't have", async () => {
  const t = await setup();
  const owner = await t.signup("noweb@shop.example");
  const make = async (over: object) => t.post(`/app/api/orgs/${owner.org}/projects`, { name: "Ada Bags", useCase: "sales", chain: "arbitrum", symbol: "USDC", address: ADDR, proof: await t.proof(owner.cookie, owner.pk), ...over }, owner.cookie);
  assert.equal((await make({ allowedOrigins: ["https://evil.example"] })).statusCode, 400, "no site, so no site may show its checkout");
  const made = await make({});
  assert.equal(made.statusCode, 201, made.body);
  const p = made.json().project as { id: string; domain: string; webhookUrl: string };
  assert.deepEqual([p.domain, p.webhookUrl], ["", ""]);
  const l = (await t.post(`/app/api/orgs/${owner.org}/projects/${p.id}/links`, { label: "Bag", amountCents: 5000, page: { description: "Brown" } }, owner.cookie)).json().link as { id: string };
  const page = await t.h.app.inject({ url: `/l/${l.id}` });
  assert.match(page.body, /Ada Bags/);
  const go = await t.h.app.inject({ method: "POST", url: `/l/${l.id}/buy`, headers: { "content-type": "application/x-www-form-urlencoded" }, payload: "" });
  const co = await t.h.app.inject({ url: "/v1/checkout", headers: { "x-checkout-token": String(go.headers.location).split("#")[1] as string } });
  assert.equal(co.statusCode, 200, co.body);
  assert.equal("returnUrl" in co.json(), false);
  t.h.advance(3 * 86_400_000);
  await t.h.engine.tick();
  await t.h.engine.tick();
  const sent = await t.h.engine.webhookDeliveries(p.id);
  assert.ok(sent.length > 0 && sent.every((o) => o.status === "skipped" && o.attempts === 0), JSON.stringify(sent.map((o) => o.status)));
  assert.equal((await t.post(`/app/api/orgs/${owner.org}/projects/${p.id}/webhook/test`, {}, owner.cookie)).statusCode, 400);
});

test("PEN: a screen left open doesn't stay signed in by asking for news itself", async () => {
  const t = await setup();
  const s = await t.signup("left@open.example");
  const ask = (away: boolean) => t.app.inject({ url: `/app/api/orgs/${s.org}/pulse`, headers: { cookie: s.cookie, ...(away ? { "x-recievr-away": "1" } : {}) } });
  for (let i = 0; i < 4; i++) {
    t.tick(10 * 60_000);
    assert.equal((await ask(false)).statusCode, 200, "someone is there");
  }
  t.tick(20 * 60_000);
  assert.equal((await ask(true)).statusCode, 200);
  t.tick(11 * 60_000);
  assert.equal((await ask(true)).statusCode, 401, "31 minutes since anyone touched it");
});

test("the bell counts only payments that need a person, and only this business's", async () => {
  const t = await setup();
  const s = await t.signup("bell@shop.example");
  const other = await t.signup("other@shop.example");
  const p = await t.newProject(s);
  const link = (await t.post(`/app/api/orgs/${s.org}/projects/${p.project.id}/links`, { label: "Bag", amountCents: 2000 }, s.cookie)).json().link as { id: string };
  for (let i = 0; i < 2; i++) await t.h.app.inject({ url: `/l/${link.id}?again=1` });
  const look = async (x: { cookie: string; org: string }) => ((await t.get(`/app/api/orgs/${x.org}/pulse`, x.cookie)).json() as { look: { id: string; state: string }[] }).look;
  assert.deepEqual(await look(s), []);
  const [a] = await t.h.engine.recentSessions(p.project.id, 2);
  const was = (await t.h.store.getSession(a!.id))!;
  await t.h.store.saveSession({ ...was.value, state: "underpaid" }, was.version, []);
  assert.deepEqual((await look(s)).map((x) => [x.id, x.state]), [[a!.id, "underpaid"]]);
  assert.deepEqual(await look(other), []);
});
