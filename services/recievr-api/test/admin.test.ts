/** The owner dashboard's server, attacked and used, on real stores, with real passkey checks. */
import assert from "node:assert/strict";
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { toChecksumAddress } from "@recievr/core";
import { AesGcmSealer, MemoryControlStore, Outflows, type SqlClient } from "@recievr/engine";
import { buildAdminServer, passkeySpki } from "../src/admin-server.js";
import { HttpSigner, type SignerAssertion } from "../src/adapters.js";
import { addOwner, newEnrollLink, OwnerAuth, OwnerStore, totp, unbase32, type NewOwner } from "../src/owner.js";
import { harness } from "./harness.js";
import { town } from "../../../packages/recievr-local/test/town.js";
import { LocalPartners } from "@recievr/local";
import { Accounts, AccountStore } from "../src/accounts.js";
import { pgliteClient } from "../src/runtime.js";
import { SoftPasskey } from "./soft-passkey.js";

function pglite(db: PGlite): SqlClient {
  const wrap = (q: Pick<PGlite, "query">): SqlClient => ({
    query: (text, params) => q.query(text, params ?? []) as never,
    transaction: (fn) => db.transaction((tx) => fn(wrap(tx as unknown as PGlite))),
  });
  return wrap(db);
}

const ORIGIN = "https://desk.pay.example.com";
const RP = "desk.pay.example.com";
const ADDR = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
const ME = "owner@example.com";
const cookieOf = (r: { headers: Record<string, unknown> }) => String(r.headers["set-cookie"]).split(";")[0] as string;
type Opts = { flow: string; options: Record<string, unknown> };

async function setup(extra: Partial<Parameters<typeof buildAdminServer>[0]> = {}) {
  const h = await harness();
  const db = new PGlite();
  const owner = new OwnerStore(pglite(db), new AesGcmSealer([["k1", randomBytes(32)]]));
  await owner.migrate();
  let now = Date.now();
  const sent: { to: string[]; subject: string }[] = [];
  const auth = new OwnerAuth(owner, { origin: ORIGIN, rpID: RP, rpName: "Recievr" }, { send: async (to, subject) => void sent.push({ to, subject }) }, () => now);
  const app = buildAdminServer({ engine: h.engine, payouts: h.payouts, auth, owner, ...extra });
  await app.ready();
  let ip = 1;
  const post = (url: string, payload: unknown, cookie = "", extra: Record<string, string> = {}) => {
    const { ip: from, ...headers } = extra;
    return app.inject({ method: "POST", url, payload: payload as object, remoteAddress: from ?? "10.0.0.1", headers: { origin: ORIGIN, "x-recievr-admin": "1", cookie, ...headers } });
  };
  const get = (url: string, cookie = "") => app.inject({ method: "GET", url, headers: { cookie } });

  /** Adds an owner on the "server" and registers a passkey through the setup link. */
  const enroll = async (email = ME): Promise<{ creds: NewOwner; pk: SoftPasskey; cookie: string }> => {
    const creds = await addOwner(owner, email, new Date(now));
    const pk = new SoftPasskey(ORIGIN, RP);
    const o = await post("/admin/api/enroll/options", { token: creds.enrollToken });
    assert.equal(o.statusCode, 200, o.body);
    const { flow, options } = o.json() as Opts;
    const f = await post("/admin/api/enroll/finish", { flow, response: pk.create(options), name: "Laptop" });
    assert.equal(f.statusCode, 200, f.body);
    return { creds, pk, cookie: cookieOf(f) };
  };
  const login = async (pk: SoftPasskey, email = ME, from = `10.0.1.${ip++}`) => {
    const o = await post("/admin/api/login/options", { email }, "", { ip: from });
    if (o.statusCode !== 200) return o;
    const { flow, options } = o.json() as Opts;
    return post("/admin/api/login/finish", { flow, response: pk.get(options) }, "", { ip: from });
  };
  const proof = async (cookie: string, pk: SoftPasskey) => {
    const o = await post("/admin/api/step-up/options", {}, cookie);
    assert.equal(o.statusCode, 200, o.body);
    const { flow, options } = o.json() as Opts;
    const f = await post("/admin/api/step-up/finish", { flow, response: pk.get(options) }, cookie);
    assert.equal(f.statusCode, 200, f.body);
    return (f.json() as { proof: string }).proof;
  };
  const code = (creds: NewOwner, offset = 0) => totp(unbase32(creds.totpSecret), Math.floor(now / 30_000) + offset);
  const wrongCode = (creds: NewOwner) => (code(creds) === "000000" ? "111111" : "000000");
  return { h, db, owner, app, post, get, enroll, login, proof, code, wrongCode, sent, tick: (ms: number) => (now += ms) };
}

const project = (extra: Record<string, unknown> = {}) => ({ name: "Senfive", domain: "senfive.com", webhookUrl: "https://senfive.com/api/recievr", allowedOrigins: ["https://senfive.com"], chain: "arbitrum", symbol: "USDC", address: ADDR, ...extra });

/* ---------- getting in ---------- */

test("the setup link registers a passkey once, then is dead; links expire after 30 minutes", async () => {
  const t = await setup();
  const { creds, cookie } = await t.enroll();
  assert.match(cookie, /^__Host-recievr_owner=/);
  assert.equal((await t.get("/admin/api/me", cookie)).json().email, ME);
  // used: the same link can't add a second (attacker's) passkey
  assert.equal((await t.post("/admin/api/enroll/options", { token: creds.enrollToken })).statusCode, 410);
  const { enrollToken } = await newEnrollLink(t.owner, ME, new Date());
  t.tick(31 * 60_000);
  assert.equal((await t.post("/admin/api/enroll/options", { token: enrollToken })).statusCode, 410);
});

test("a passkey made on a look-alike site can't be registered or used", async () => {
  const t = await setup();
  const creds = await addOwner(t.owner, ME);
  const phish = new SoftPasskey("https://desk-pay-example.com", RP);
  const o1 = (await t.post("/admin/api/enroll/options", { token: creds.enrollToken })).json() as Opts;
  assert.equal((await t.post("/admin/api/enroll/finish", { flow: o1.flow, response: phish.create(o1.options) })).statusCode, 400);
  const { enrollToken } = await newEnrollLink(t.owner, ME);
  const pk = new SoftPasskey(ORIGIN, RP);
  const o2 = (await t.post("/admin/api/enroll/options", { token: enrollToken })).json() as Opts;
  assert.equal((await t.post("/admin/api/enroll/finish", { flow: o2.flow, response: pk.create(o2.options) })).statusCode, 200);
  // a phishing page relays the challenge; the browser signs it for the phishing origin
  const o = (await t.post("/admin/api/login/options", { email: ME })).json() as Opts;
  assert.equal((await t.post("/admin/api/login/finish", { flow: o.flow, response: pk.get(o.options, "https://desk-pay-example.com") })).statusCode, 401);
});

test("sign-in is a passkey with user verification; no password, no replay, no clones", async () => {
  const t = await setup();
  const { pk } = await t.enroll();
  const ok = await t.login(pk);
  assert.equal(ok.statusCode, 200, ok.body);
  const set = String(ok.headers["set-cookie"]);
  for (const flag of ["HttpOnly", "SameSite=Strict", "Secure", "Path=/"]) assert.match(set, new RegExp(flag));
  // a touch without the face or fingerprint check is refused
  const lazy = Object.assign(Object.create(Object.getPrototypeOf(pk)), pk, { opts: { userVerified: false } }) as SoftPasskey;
  assert.equal((await t.login(lazy)).statusCode, 401);
  // a captured response can't be replayed: the challenge is single use
  const o = (await t.post("/admin/api/login/options", { email: ME })).json() as Opts;
  const resp = pk.get(o.options);
  assert.equal((await t.post("/admin/api/login/finish", { flow: o.flow, response: resp })).statusCode, 200);
  assert.equal((await t.post("/admin/api/login/finish", { flow: o.flow, response: resp })).statusCode, 401);
  // a cloned passkey (its counter going backwards) is refused
  const o2 = (await t.post("/admin/api/login/options", { email: ME })).json() as Opts;
  assert.equal((await t.post("/admin/api/login/finish", { flow: o2.flow, response: pk.get(o2.options, ORIGIN, 1) })).statusCode, 401);
  // the old password route is gone
  assert.notEqual((await t.post("/admin/api/login", { password: "x", code: "123456" })).statusCode, 200);
});

test("the sign-in form doesn't reveal which emails are owners", async () => {
  const t = await setup();
  await t.enroll();
  type O = { options: { allowCredentials: { id: string }[] } };
  const real = (await t.post("/admin/api/login/options", { email: ME })).json() as O;
  const fake = (await t.post("/admin/api/login/options", { email: "nobody@example.com" })).json() as O;
  const fake2 = (await t.post("/admin/api/login/options", { email: "nobody@example.com" })).json() as O;
  assert.equal(real.options.allowCredentials.length, fake.options.allowCredentials.length);
  assert.equal(real.options.allowCredentials[0]!.id.length, fake.options.allowCredentials[0]!.id.length);
  assert.deepEqual(Object.keys(real.options.allowCredentials[0]!).sort(), Object.keys(fake.options.allowCredentials[0]!).sort());
  assert.deepEqual(fake.options.allowCredentials, fake2.options.allowCredentials); // stable, like a real one
  assert.deepEqual(Object.keys(real.options).sort(), Object.keys(fake.options).sort());
});

test("failures slow the address they come from, with delays that grow and then pass", async () => {
  const t = await setup();
  const { pk } = await t.enroll();
  const stranger = new SoftPasskey(ORIGIN, RP);
  for (let i = 0; i < 5; i++) assert.equal((await t.login(stranger, ME, "10.9.9.9")).statusCode, 401);
  const slowed = await t.login(pk, ME, "10.9.9.9");
  assert.equal(slowed.statusCode, 429);
  assert.equal(slowed.headers["retry-after"], "2");
  assert.doesNotMatch(slowed.body, /locked/i);
  assert.equal((await t.login(pk, ME, "10.8.8.8")).statusCode, 200, "another address is unaffected");
  t.tick(2_000);
  assert.equal((await t.login(stranger, ME, "10.9.9.9")).statusCode, 401);
  assert.equal((await t.login(pk, ME, "10.9.9.9")).headers["retry-after"], "4", "each failure doubles the wait");
  t.tick(4_000);
  assert.equal((await t.login(pk, ME, "10.9.9.9")).statusCode, 200, "the wait passes on its own");
});

test("a flood of failures from many addresses can't lock the owner out; it alerts them instead", async () => {
  const t = await setup();
  const { pk } = await t.enroll();
  const stranger = new SoftPasskey(ORIGIN, RP);
  for (let i = 0; i < 60; i++) await t.login(stranger, ME, `10.7.${i >> 4}.${i}`);
  assert.equal((await t.login(pk, ME, "10.6.6.6")).statusCode, 200);
  await new Promise((r) => setImmediate(r));
  const alerts = t.sent.filter((m) => /Many failed sign-ins/.test(m.subject));
  assert.equal(alerts.length, 1, "one alert, not one per failure");
  assert.deepEqual(alerts[0]!.to, [ME]);
});

test("an IPv6 attacker can't escape the delay by rotating addresses inside their /64", async () => {
  const t = await setup();
  const { pk } = await t.enroll();
  const stranger = new SoftPasskey(ORIGIN, RP);
  for (let i = 1; i <= 5; i++) await t.login(stranger, ME, `2001:db8:aa:bb::${i}`);
  assert.equal((await t.login(stranger, ME, "2001:db8:aa:bb:ffff::9")).statusCode, 429);
  assert.equal((await t.login(pk, ME, "2001:db8:aa:cc::1")).statusCode, 200, "the next /64 is fine");
});

test("at most two owners; owner emails are encrypted at rest", async () => {
  const t = await setup();
  await addOwner(t.owner, ME);
  await addOwner(t.owner, "second@example.com");
  await assert.rejects(addOwner(t.owner, "third@example.com"), /at most 2/);
  await assert.rejects(addOwner(t.owner, ME.toUpperCase()), /already an owner/);
  const raw = JSON.stringify((await t.db.query("select * from recievr_owners")).rows);
  assert.ok(!raw.includes("example.com") && !raw.includes("owner@"));
});

/* ---------- once in ---------- */

test("nothing is readable without a session; idle sessions end; a removed owner is out", async () => {
  const t = await setup();
  for (const u of ["/admin/api/overview", "/admin/api/projects", "/admin/api/activity", "/admin/api/security", "/admin/api/projects/mer_000000000001"]) assert.equal((await t.get(u)).statusCode, 401, u);
  assert.equal((await t.get("/admin/api/projects", "__Host-recievr_owner=forged")).statusCode, 401);
  const { cookie, pk } = await t.enroll();
  assert.equal((await t.get("/admin/api/projects", cookie)).statusCode, 200);
  t.tick(31 * 60_000);
  assert.equal((await t.get("/admin/api/projects", cookie)).statusCode, 401);
  const again = cookieOf(await t.login(pk));
  await t.owner.remove((await t.owner.byEmail(ME))!.id);
  assert.equal((await t.get("/admin/api/projects", again)).statusCode, 401);
});

test("changes from another site are refused (no cross-site request forgery)", async () => {
  const t = await setup();
  const { cookie, pk } = await t.enroll();
  const body = { ...project({ name: "Evil" }), proof: await t.proof(cookie, pk) };
  assert.equal((await t.app.inject({ method: "POST", url: "/admin/api/projects", payload: body, headers: { origin: ORIGIN, cookie } })).statusCode, 403);
  assert.equal((await t.post("/admin/api/projects", body, cookie, { origin: "https://evil.example" })).statusCode, 403);
  assert.equal((await t.app.inject({ method: "POST", url: "/admin/api/projects", payload: body, headers: { "x-recievr-admin": "1", cookie } })).statusCode, 403);
  assert.equal(JSON.parse((await t.get("/admin/api/projects", cookie)).body).length, 0);
});

test("keys and money need a fresh passkey touch: single use, this session only, two minutes", async () => {
  const t = await setup();
  const { cookie, pk } = await t.enroll();
  const second = cookieOf(await t.login(pk));
  assert.equal((await t.post("/admin/api/projects", project(), cookie)).statusCode, 400);
  assert.equal((await t.post("/admin/api/projects", { ...project(), proof: "x".repeat(32) }, cookie)).statusCode, 403);
  const p = await t.proof(cookie, pk);
  assert.equal((await t.post("/admin/api/projects", { ...project(), proof: p }, second)).statusCode, 403); // another session's proof...
  assert.equal((await t.post("/admin/api/projects", { ...project(), proof: p }, cookie)).statusCode, 403); // ...is burned once tried
  const p2 = await t.proof(cookie, pk);
  assert.equal((await t.post("/admin/api/projects", { ...project(), proof: p2 }, cookie)).statusCode, 201);
  assert.equal((await t.post("/admin/api/projects", { ...project({ name: "Again" }), proof: p2 }, cookie)).statusCode, 403);
  const p3 = await t.proof(cookie, pk);
  t.tick(2 * 60_000 + 1);
  assert.equal((await t.post("/admin/api/projects", { ...project({ name: "Late" }), proof: p3 }, cookie)).statusCode, 403);
});

/* ---------- recovery and account settings ---------- */

test("lost passkey: recovery needs the authenticator code AND a recovery code, and can only add a passkey", async () => {
  const t = await setup();
  const { creds } = await t.enroll();
  t.sent.length = 0;
  assert.equal((await t.post("/admin/api/recover", { email: ME, code: t.code(creds), recoveryCode: "aaaa-bbbb-cccc-dddd" })).statusCode, 401);
  t.tick(30_000);
  assert.equal((await t.post("/admin/api/recover", { email: ME, code: t.wrongCode(creds), recoveryCode: creds.recoveryCodes[0] })).statusCode, 401);
  const r = await t.post("/admin/api/recover", { email: ME, code: t.code(creds), recoveryCode: creds.recoveryCodes[0]!.toUpperCase() });
  assert.equal(r.statusCode, 200, r.body);
  assert.ok(t.sent.some((m) => /Recovery was used/.test(m.subject)));
  const rc = cookieOf(r);
  assert.equal((await t.get("/admin/api/projects", rc)).statusCode, 403);
  assert.equal((await t.post("/admin/api/step-up/options", {}, rc)).statusCode, 403);
  const o = (await t.post("/admin/api/security/passkeys/options", {}, rc)).json() as Opts;
  const fresh = new SoftPasskey(ORIGIN, RP);
  const f = await t.post("/admin/api/security/passkeys/finish", { flow: o.flow, response: fresh.create(o.options), name: "New phone" }, rc);
  assert.equal(f.statusCode, 200, f.body);
  assert.equal((await t.get("/admin/api/security", rc)).statusCode, 401);
  assert.equal((await t.login(fresh)).statusCode, 200);
  t.tick(30_000);
  assert.equal((await t.post("/admin/api/recover", { email: ME, code: t.code(creds), recoveryCode: creds.recoveryCodes[0] })).statusCode, 401);
});

test("the recovery address can't change without a passkey touch or an authenticator code", async () => {
  const t = await setup();
  const { cookie, pk, creds } = await t.enroll();
  assert.equal((await t.post("/admin/api/security/recovery-email", { email: "attacker@evil.example" }, cookie)).statusCode, 403);
  assert.equal((await t.post("/admin/api/security/recovery-email", { email: "attacker@evil.example", code: t.wrongCode(creds) }, cookie)).statusCode, 403);
  assert.equal((await t.post("/admin/api/security/recovery-email", { email: "backup@example.com", code: t.code(creds) }, cookie)).statusCode, 200);
  assert.equal((await t.post("/admin/api/security/recovery-email", { email: "attacker@evil.example", code: t.code(creds) }, cookie)).statusCode, 403);
  t.sent.length = 0;
  assert.equal((await t.post("/admin/api/security/recovery-email", { email: "new@example.com", proof: await t.proof(cookie, pk) }, cookie)).statusCode, 200);
  assert.ok(t.sent.some((m) => m.to.includes("backup@example.com") && m.to.includes("new@example.com")));
  assert.equal((await t.get("/admin/api/security", cookie)).json().recoveryEmail, "new@example.com");
});

test("passkeys: adding needs a touch; the last one can't be removed; removing signs other sessions out", async () => {
  const t = await setup();
  const { cookie, pk } = await t.enroll();
  assert.equal((await t.post("/admin/api/security/passkeys/options", {}, cookie)).statusCode, 403);
  const o = (await t.post("/admin/api/security/passkeys/options", { proof: await t.proof(cookie, pk) }, cookie)).json() as Opts;
  const key2 = new SoftPasskey(ORIGIN, RP);
  assert.equal((await t.post("/admin/api/security/passkeys/finish", { flow: o.flow, response: key2.create(o.options), name: "Security key" }, cookie)).statusCode, 200);
  const other = cookieOf(await t.login(key2));
  const sec = (await t.get("/admin/api/security", cookie)).json() as { passkeys: { name: string }[] };
  assert.deepEqual(sec.passkeys.map((p) => p.name), ["Laptop", "Security key"]);
  assert.equal((await t.post(`/admin/api/security/passkeys/${key2.id}/remove`, { proof: await t.proof(cookie, pk) }, cookie)).statusCode, 200);
  assert.equal((await t.get("/admin/api/projects", other)).statusCode, 401);
  assert.equal((await t.login(key2)).statusCode, 401);
  assert.equal((await t.post(`/admin/api/security/passkeys/${pk.id}/remove`, { proof: await t.proof(cookie, pk) }, cookie)).statusCode, 403);
});

/* ---------- running projects ---------- */

test("adding a project: secrets are shown once and never readable again", async () => {
  const t = await setup();
  const { cookie, pk } = await t.enroll();
  const r = await t.post("/admin/api/projects", { ...project(), proof: await t.proof(cookie, pk) }, cookie);
  assert.equal(r.statusCode, 201, r.body);
  const created = r.json() as { project: { id: string }; apiKey: string; webhookSecret: string };
  assert.match(created.apiKey, /^rcsk_test_/);
  assert.ok((await t.h.session(created.apiKey)).id);
  const detail = (await t.get(`/admin/api/projects/${created.project.id}`, cookie)).body;
  const list = (await t.get("/admin/api/projects", cookie)).body;
  for (const text of [detail, list]) {
    assert.ok(!text.includes(created.apiKey.slice(-20)));
    assert.ok(!text.includes(created.webhookSecret.slice(-20)));
    assert.ok(!text.includes('"hash"'));
  }
  assert.equal(JSON.parse(detail).sessions.length, 1);
});

test("settlement changes: look-alikes refused, new addresses wait 24 hours, all logged and encrypted", async () => {
  const t = await setup();
  const { cookie, pk } = await t.enroll();
  const r = await t.post("/admin/api/projects", { ...project({ name: "Shop", domain: "shop.example" }), proof: await t.proof(cookie, pk) }, cookie);
  const id = (r.json() as { project: { id: string } }).project.id;
  const bad = await t.post(`/admin/api/projects/${id}/settlement`, { address: toChecksumAddress(`0x90f79bf6${"a".repeat(25)}e93b906`), proof: await t.proof(cookie, pk) }, cookie);
  assert.equal(bad.statusCode, 400);
  assert.match(bad.body, /looks like the current one/);
  const good = await t.post(`/admin/api/projects/${id}/settlement`, { address: "0x976EA74026E726554dB657fA54763abd0C3a0aa9", proof: await t.proof(cookie, pk) }, cookie);
  assert.equal(good.statusCode, 200, good.body);
  const usable = new Date((good.json() as { settlement: { usableFrom: string } }).settlement.usableFrom).getTime();
  assert.ok(usable - Date.now() > 23 * 3600_000);
  const log = (await t.get("/admin/api/activity", cookie)).json() as { action: string; by?: string }[];
  assert.ok(log.some((e) => e.action === "settlement address changed" && e.by === ME));
  const raw = JSON.stringify((await t.db.query("select * from recievr_audit")).rows);
  assert.ok(!raw.includes("settlement") && !raw.includes("976EA740") && !raw.includes(ME));
});

test("replacing a key stops the old one at once; pausing stops new checkouts", async () => {
  const t = await setup();
  const { cookie, pk } = await t.enroll();
  const r = await t.post("/admin/api/projects", { ...project({ name: "App", domain: "app.example" }), proof: await t.proof(cookie, pk) }, cookie);
  const { project: p, apiKey } = r.json() as { project: { id: string }; apiKey: string };
  const fresh = ((await t.post(`/admin/api/projects/${p.id}/rotate-key`, { proof: await t.proof(cookie, pk) }, cookie)).json() as { apiKey: string }).apiKey;
  const old = await t.h.app.inject({ method: "POST", url: "/v1/sessions", headers: { authorization: `Bearer ${apiKey}`, "idempotency-key": "after-rotate-1" }, payload: { amount_cents: 500, reference: "x" } });
  assert.equal(old.statusCode, 401);
  assert.ok((await t.h.session(fresh)).id);
  await t.post(`/admin/api/projects/${p.id}/pause`, { paused: true, proof: await t.proof(cookie, pk) }, cookie);
  const paused = await t.h.app.inject({ method: "POST", url: "/v1/sessions", headers: { authorization: `Bearer ${fresh}`, "idempotency-key": "after-pause-1" }, payload: { amount_cents: 500, reference: "y" } });
  assert.equal(paused.statusCode, 401);
  await t.post(`/admin/api/projects/${p.id}/pause`, { paused: false, proof: await t.proof(cookie, pk) }, cookie);
  assert.ok((await t.h.session(fresh)).id);
  const ws = await t.post(`/admin/api/projects/${p.id}/rotate-webhook-secret`, { proof: await t.proof(cookie, pk) }, cookie);
  assert.match((ws.json() as { webhookSecret: string }).webhookSecret, /^whsec_/);
  const overview = (await t.get("/admin/api/overview", cookie)).json() as { projects: number; payments24h: number };
  assert.equal(overview.projects, 1);
  assert.equal(overview.payments24h, 2);
});

test("every response carries strict security headers", async () => {
  const t = await setup();
  const r = await t.get("/admin/api/projects");
  assert.equal(r.headers["x-frame-options"], "DENY");
  assert.equal(r.headers["cache-control"], "no-store");
  assert.match(String(r.headers["content-security-policy"]), /frame-ancestors 'none'/);
});

/* ---------- payouts the signer holds for a person ---------- */

/** Stands in for the signer: holds one payout and checks a passkey answer the way the real one does, with the key the dashboard publishes. */
function fakeSigner() {
  const challenge = randomBytes(32).toString("base64url");
  const held = { id: "apr_0123456789abcdef01", reason: "first payout to this address", summary: { amount: "1500.00", coin: "USDC", to: ADDR }, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString(), challenge };
  const state = { approvers: [] as { credentialId: string; publicKey: string; origin: string; rpId: string }[], decided: [] as string[] };
  const sha = (b: Buffer) => createHash("sha256").update(b).digest();
  return {
    state,
    async approvals() {
      return { approvals: state.decided.length ? [] : [held], credentials: state.approvers.map((a) => a.credentialId), rpId: RP };
    },
    async decide(id: string, action: "approve" | "reject", a?: SignerAssertion) {
      if (id !== held.id || state.decided.length) throw new Error("no such approval");
      if (action === "approve") {
        const who = state.approvers.find((x) => x.credentialId === a?.credentialId);
        if (!who || !a) throw new Error("not an approver");
        const client = JSON.parse(Buffer.from(a.clientDataJSON, "base64url").toString()) as { type: string; challenge: string; origin: string };
        if (client.type !== "webauthn.get" || client.challenge !== challenge) throw new Error("wrong request");
        if (client.origin !== who.origin) throw new Error("wrong site");
        const auth = Buffer.from(a.authenticatorData, "base64url");
        if (!auth.subarray(0, 32).equals(sha(Buffer.from(who.rpId))) || (auth[32]! & 0x05) !== 0x05) throw new Error("wrong relying party or not verified");
        const key = createPublicKey({ key: Buffer.from(who.publicKey, "base64"), format: "der", type: "spki" });
        if (!verify(key.asymmetricKeyType === "ed25519" ? null : "sha256", Buffer.concat([auth, sha(Buffer.from(a.clientDataJSON, "base64url"))]), key, Buffer.from(a.signature, "base64url"))) throw new Error("bad signature");
      }
      state.decided.push(`${action}:${id}`);
    },
  };
}

test("a held payout is approved only by the owner's passkey, checked by the signer with the key the dashboard publishes", async () => {
  const signer = fakeSigner();
  const t = await setup({ signer, approverSite: { origin: ORIGIN, rpId: RP } });
  const { cookie, pk } = await t.enroll();

  // The dashboard publishes what goes into the signer's approver list.
  const sec = (await t.get("/admin/api/security", cookie)).json() as { passkeys: { approver: { credentialId: string; publicKey: string; origin: string; rpId: string } | null }[] };
  const approver = sec.passkeys[0]!.approver!;
  assert.equal(approver.credentialId, pk.id);
  assert.equal(approver.origin, ORIGIN);
  assert.equal(approver.rpId, RP);
  signer.state.approvers.push(approver);

  assert.equal((await t.get("/admin/api/approvals")).statusCode, 401);
  const list = (await t.get("/admin/api/approvals", cookie)).json() as { available: boolean; approvals: { id: string; challenge: string }[]; credentials: string[] };
  assert.equal(list.available, true);
  assert.deepEqual(list.credentials, [pk.id]);
  const held = list.approvals[0]!;

  const answer = (origin = ORIGIN) => {
    const r = pk.get({ challenge: held.challenge }, origin) as { id: string; response: Record<string, string> };
    return { id: r.id, response: { authenticatorData: r.response.authenticatorData, clientDataJSON: r.response.clientDataJSON, signature: r.response.signature } };
  };
  // A passkey answer made on a look-alike site is refused by the signer, and logged.
  const bad = await t.post(`/admin/api/approvals/${held.id}/approve`, answer("https://desk-pay-example.com"), cookie);
  assert.equal(bad.statusCode, 403);
  assert.doesNotMatch(bad.body, /wrong site/); // the page gets plain words; the reason goes to the log
  // Without a session nothing is forwarded.
  assert.equal((await t.post(`/admin/api/approvals/${held.id}/approve`, answer())).statusCode, 401);
  // Ids that aren't approval ids never reach the signer.
  assert.equal((await t.post(`/admin/api/approvals/apr_../../v1/forward/approve`, answer(), cookie)).statusCode, 404);

  const ok = await t.post(`/admin/api/approvals/${held.id}/approve`, answer(), cookie);
  assert.equal(ok.statusCode, 200, ok.body);
  assert.deepEqual(signer.state.decided, [`approve:${held.id}`]);
  const log = JSON.stringify((await t.get("/admin/api/activity", cookie)).json());
  assert.match(log, /payout approval refused by the signer/);
  assert.match(log, /wrong site/);
  assert.match(log, /payout approved/);
});

test("declining a held payout needs a fresh passkey touch; without a signer the page says so", async () => {
  const signer = fakeSigner();
  const t = await setup({ signer, approverSite: { origin: ORIGIN, rpId: RP } });
  const { cookie, pk } = await t.enroll();
  const id = "apr_0123456789abcdef01";
  assert.equal((await t.post(`/admin/api/approvals/${id}/reject`, {}, cookie)).statusCode, 400);
  assert.equal((await t.post(`/admin/api/approvals/${id}/reject`, { proof: "x".repeat(32) }, cookie)).statusCode, 403);
  assert.deepEqual(signer.state.decided, []);
  const r = await t.post(`/admin/api/approvals/${id}/reject`, { proof: await t.proof(cookie, pk) }, cookie);
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(signer.state.decided, [`reject:${id}`]);

  const none = await setup();
  const o = await none.enroll();
  assert.deepEqual((await none.get("/admin/api/approvals", o.cookie)).json(), { available: false, approvals: [], credentials: [], rpId: null });
  const sec = (await none.get("/admin/api/security", o.cookie)).json() as { passkeys: { approver: unknown }[] };
  assert.equal(sec.passkeys[0]!.approver, null);
});

test("the published approver key is the passkey's own public key", () => {
  const pk = new SoftPasskey(ORIGIN, RP);
  const reg = pk.create({ challenge: "AAAA", rp: { id: RP }, user: { id: "dQ" } }) as { response: { attestationObject: string } };
  // The COSE key is the tail of authData inside the attestation object.
  const att = Buffer.from(reg.response.attestationObject, "base64url");
  const cose = att.subarray(att.indexOf(Buffer.from([0xa5, 0x01, 0x02])));
  const spki = passkeySpki(cose.toString("base64url"));
  assert.ok(spki);
  const key = createPublicKey({ key: Buffer.from(spki!, "base64"), format: "der", type: "spki" });
  assert.equal(key.asymmetricKeyType, "ec");
  const r = pk.get({ challenge: "AAAA" }) as { response: { authenticatorData: string; clientDataJSON: string; signature: string } };
  const data = Buffer.concat([Buffer.from(r.response.authenticatorData, "base64url"), createHash("sha256").update(Buffer.from(r.response.clientDataJSON, "base64url")).digest()]);
  assert.ok(verify("sha256", data, key, Buffer.from(r.response.signature, "base64url")));
  assert.equal(passkeySpki("AAAA"), null);
});

test("the signer client: 202 is waiting (never a failure), 400 is a refusal, every request is signed", async () => {
  const seen: { path: string; ts: string; sig: string; body: string }[] = [];
  let answer: [number, unknown] = [200, { txHash: "0x" + "ab".repeat(32) }];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const h = init.headers as Record<string, string>;
    seen.push({ path: new URL(url).pathname, ts: h["x-recievr-timestamp"]!, sig: h["x-recievr-signature"]!, body: String(init.body ?? "") });
    return new Response(JSON.stringify(answer[1]), { status: answer[0], headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const key = "k".repeat(32);
  const s = new HttpSigner("https://signer.internal:8443", key, fetchImpl);
  const { createHmac } = await import("node:crypto");
  const { isSignerPending } = await import("@recievr/core");

  answer = [202, { pending: "approval", reason: "a person must approve this payout first", approvalId: "apr_0123456789abcdef01" }];
  await assert.rejects(s.approvals(), /signer refused/);
  answer = [200, { approvals: [], credentials: [], rpId: RP }];
  assert.deepEqual(await s.approvals(), { approvals: [], credentials: [], rpId: RP });
  const last = seen.at(-1)!;
  assert.equal(last.path, "/v1/approvals");
  assert.equal(last.sig, createHmac("sha256", key).update(`${last.ts}.${last.path}.${last.body}`).digest("hex"));

  answer = [400, { error: "not an approver" }];
  await assert.rejects(s.decide("apr_0123456789abcdef01", "approve", { credentialId: "a", authenticatorData: "b", clientDataJSON: "c", signature: "d" }), /not an approver/);
  await assert.rejects(s.decide("apr_../../v1/forward", "reject"), /not an approval id/);
  assert.equal(seen.filter((x) => x.path.includes("forward")).length, 0);

  // A forward held for a person surfaces as SignerPending, which the engine and payouts don't count as a failure.
  const post = (s as unknown as { post(path: string, body: unknown): Promise<unknown> }).post.bind(s);
  answer = [202, { pending: "approval", reason: "a person must approve this payout first", approvalId: "apr_0123456789abcdef01" }];
  const err = await post("/v1/forward", { x: 1 }).catch((e: unknown) => e);
  assert.ok(isSignerPending(err));
  assert.equal((err as { approvalId?: string }).approvalId, "apr_0123456789abcdef01");
  answer = [400, { error: "refused" }];
  const no = await post("/v1/forward", { x: 1 }).catch((e: unknown) => e);
  assert.ok(no instanceof Error && !isSignerPending(no));
});

test("customer reports a person must see are listed with what the check found, and closed with a note", async () => {
  const t = await setup();
  const { cookie } = await t.enroll();
  const m = await t.h.merchant();
  const s = await t.h.session(m.api_key);
  await t.h.engine.reportIssue(s.client_token, { category: "other", message: "<img src=x onerror=alert(1)>", contact: "buyer@example.com" });
  const list = (await t.get("/admin/api/reports", cookie)).json() as { id: string; session: string; message: string; contact: string; outcome: string; projectName: string }[];
  assert.equal(list.length, 1);
  assert.equal(list[0]!.message, "<img src=x onerror=alert(1)>", "returned as data; the page shows it as text");
  assert.equal(list[0]!.contact, "buyer@example.com");
  assert.equal(list[0]!.outcome, "needs_person");
  assert.equal((await t.get("/admin/api/reports")).statusCode, 401);
  const ov = (await t.get("/admin/api/overview", cookie)).json() as { attention: { kind: string; note: string }[] };
  assert.ok(ov.attention.some((a) => a.kind === "report" && /1 customer report needs a person/.test(a.note)));
  const close = await t.post(`/admin/api/reports/${list[0]!.session}/${list[0]!.id}/resolve`, { note: "Arrived late; matched to the order." }, cookie);
  assert.equal(close.statusCode, 200, close.body);
  assert.equal(((await t.get("/admin/api/reports", cookie)).json() as unknown[]).length, 0);
  assert.match(JSON.stringify((await t.get("/admin/api/activity", cookie)).json()), /customer report closed/);
});

test("guessing recovery codes from many addresses is slowed for that email, but passkey sign-in still works", async () => {
  const t = await setup();
  const { creds, pk } = await t.enroll();
  for (let i = 0; i < 5; i++) {
    const r = await t.post("/admin/api/recover", { email: ME, code: t.wrongCode(creds), recoveryCode: creds.recoveryCodes[0] }, "", { ip: `10.40.0.${i}` });
    assert.equal(r.statusCode, 401);
  }
  const fresh = await t.post("/admin/api/recover", { email: ME, code: t.code(creds), recoveryCode: creds.recoveryCodes[0] }, "", { ip: "10.41.0.1" });
  assert.equal(fresh.statusCode, 429, "a new address doesn't reset the count for this email");
  assert.ok(Number(fresh.headers["retry-after"]) >= 30);
  assert.equal((await t.login(pk, ME, "10.41.0.2")).statusCode, 200, "the owner can still sign in");
});

/* ---------- M6: the outflow pause ---------- */

test("M6: one owner pauses money going out with a passkey; only a second owner can lift it", async () => {
  const alerts: string[] = [];
  const outflows = new Outflows(new MemoryControlStore(), { now: () => new Date(), alert: (s) => alerts.push(s) });
  const t = await setup({ outflows });
  const ada = await t.enroll("ada@example.com");
  const grace = await t.enroll("grace@example.com");
  assert.equal((await t.post("/admin/api/outflows/pause", { reason: "checking a report", proof: "x".repeat(20) }, ada.cookie)).statusCode, 403, "a passkey touch is needed");
  assert.equal((await t.post("/admin/api/outflows/pause", { reason: "checking a report", proof: await t.proof(ada.cookie, ada.pk) }, ada.cookie)).statusCode, 200);
  assert.equal((await t.get("/admin/api/outflows", ada.cookie)).json().paused, true);
  for (let i = 0; i < 2; i++) {
    const r = await t.post("/admin/api/outflows/resume", { proof: await t.proof(ada.cookie, ada.pk) }, ada.cookie);
    assert.equal(r.json().paused, true, "the owner who asked can't lift it alone, however often they ask");
  }
  assert.deepEqual((await t.get("/admin/api/outflows", grace.cookie)).json().waitingOn, ["ada@example.com"]);
  const lifted = await t.post("/admin/api/outflows/resume", { proof: await t.proof(grace.cookie, grace.pk) }, grace.cookie);
  assert.equal(lifted.json().paused, false);
  assert.deepEqual(alerts, ["Recievr paused all money going out", "Recievr resumed money going out"]);
  const log = (await t.get("/admin/api/activity", ada.cookie)).json() as { action: string }[];
  assert.ok(log.some((e) => e.action === "money going out paused") && log.some((e) => e.action === "money going out resumed"));
  assert.equal((await t.get("/admin/api/outflows")).statusCode, 401, "nothing without a session");
});

/* ---------- businesses waiting for live payments ---------- */

test("business reviews: owners see what was sent and decide with a passkey touch", async () => {
  const store = new AccountStore(pgliteClient(new PGlite()), new AesGcmSealer([["k1", randomBytes(32)]]), "pepper-".repeat(6));
  await store.migrate();
  const mails: string[] = [];
  const accounts = new Accounts(store, { origin: "https://live.pay.example.com", rpID: "live.pay.example.com", rpName: "Recievr" }, { send: async (_to, subject) => void mails.push(subject) }, Date.now, undefined, "live");
  const business = { legalName: "Northwind Audio Ltd", country: "GB", website: "https://northwind.example", sells: "Headphones", monthlyVolume: "10k-100k" as const, applicantRole: "Founder" };
  const review = { status: "submitted" as const, business, submittedAt: new Date().toISOString(), submittedBy: "acct_x", decidedAt: null, decidedBy: null, note: null };
  await store.putOrg({ id: "org_northwind01", name: "Northwind Audio", mode: "live", review, projects: [], createdAt: new Date().toISOString() });
  await store.putOrg({ id: "org_draftonly01", name: "Not sent yet", mode: "live", review: { ...review, status: "draft", submittedAt: null }, projects: [], createdAt: new Date().toISOString() });
  const t = await setup({ accounts });
  const { pk, cookie } = await t.enroll();
  // The overview counts businesses and people, and says a review is waiting; numbers only, no names or emails.
  await store.insert({ id: "acct_bea0000001", email: "bea@northwind.example", userHandle: "hb", passkeys: [], recoveryCodes: [], recoveryContact: null, recovery: null, networks: [], createdAt: new Date().toISOString() });
  const ov = (await t.get("/admin/api/overview", cookie)).json() as { people: { businesses: number; liveBusinesses: number; people: number; newPeople7d: number; reviewsWaiting: number; daily: { people: number }[] }; checks: Record<string, number>; attention: { kind: string }[] };
  assert.equal(ov.people.businesses, 2);
  assert.equal(ov.people.liveBusinesses, 2);
  assert.equal(ov.people.people, 1);
  assert.equal(ov.people.newPeople7d, 1);
  assert.equal(ov.people.reviewsWaiting, 1, "drafts aren't counted");
  assert.equal(ov.people.daily.length, 14);
  assert.equal(ov.people.daily.at(-1)?.people, 1, "today's sign-up");
  assert.deepEqual(Object.keys(ov.checks).sort(), ["failed", "held", "pausedProjects", "payoutsWaiting", "reports", "unconfirmed", "webhooksFailing"]);
  assert.ok(ov.attention.some((a) => a.kind === "review"));
  assert.doesNotMatch(JSON.stringify(ov.people), /northwind|bea@/i, "counts only");
  assert.equal((await t.get("/admin/api/reviews")).statusCode, 401, "owners only");
  const list = (await t.get("/admin/api/reviews", cookie)).json() as { on: boolean; reviews: { id: string; status: string; business: { legalName: string } }[] };
  assert.equal(list.on, true);
  assert.deepEqual(list.reviews.map((r) => r.id), ["org_northwind01"], "drafts aren't shown");
  assert.equal(list.reviews[0]?.business.legalName, "Northwind Audio Ltd");
  const url = "/admin/api/reviews/org_northwind01/decide";
  assert.notEqual((await t.post(url, { approve: true, proof: "x".repeat(20) }, cookie)).statusCode, 200, "needs a real passkey touch");
  const ok = await t.post(url, { approve: true, proof: await t.proof(cookie, pk) }, cookie);
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().review.status, "approved");
  assert.equal((await store.org("org_northwind01"))?.review?.decidedBy, ME);
  assert.equal((await t.post(url, { approve: false, note: "again", proof: await t.proof(cookie, pk) }, cookie)).statusCode, 409, "decided once");
  // levels: approval put basic limits on the business's projects; an owner raises them with a passkey touch
  const proj = await t.h.engine.registerMerchant({ name: "Northwind", domain: "northwind.example", webhookUrl: "https://northwind.example/h", allowedOrigins: ["https://northwind.example"], settlement: { chain: "arbitrum", symbol: "USDC", address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" } });
  const o = await store.org("org_northwind01");
  await store.putOrg({ ...o!, projects: [proj.merchant.id] });
  const lvl = "/admin/api/reviews/org_northwind01/level";
  assert.notEqual((await t.post(lvl, { tier: "verified", proof: "x".repeat(20) }, cookie)).statusCode, 200);
  assert.equal((await t.post(lvl, { tier: "enhanced", perCheckoutCents: 2_000_000, proof: await t.proof(cookie, pk) }, cookie)).statusCode, 400, "enhanced needs both numbers");
  const set = await t.post(lvl, { tier: "enhanced", perCheckoutCents: 2_000_000, monthlyCents: 20_000_000, proof: await t.proof(cookie, pk) }, cookie);
  assert.equal(set.statusCode, 200, set.body);
  assert.deepEqual((await t.h.engine.merchant(proj.merchant.id)).limits, { perCheckoutCents: 2_000_000, monthlyCents: 20_000_000, group: [proj.merchant.id] });
  assert.equal((await t.get("/admin/api/reviews", cookie)).json().reviews[0].level.tier, "enhanced");

  // finding a business and its people; pausing a person and a business
  const acct = await store.byEmail("ada@northwind.example");
  if (!acct) {
    await store.insert({ id: "acct_ada0000001", email: "ada@northwind.example", userHandle: "h", passkeys: [], recoveryCodes: [], recoveryContact: null, recovery: null, networks: [], createdAt: new Date().toISOString() });
    await store.putMember({ orgId: "org_northwind01", accountId: "acct_ada0000001", role: "owner", addedAt: new Date().toISOString(), addedBy: null });
  }
  assert.equal((await t.get("/admin/api/directory?q=ada@", cookie)).json().results[0].people[0].email, "ada@northwind.example");
  assert.equal((await t.get("/admin/api/directory?q=nobody-here", cookie)).json().results.length, 0);
  const sus = "/admin/api/people/acct_ada0000001/suspend";
  assert.equal((await t.post(sus, { suspend: true, proof: await t.proof(cookie, pk) }, cookie)).statusCode, 400, "a reason is needed");
  assert.equal((await t.post(sus, { suspend: true, reason: "Chargeback fraud report", proof: await t.proof(cookie, pk) }, cookie)).statusCode, 200);
  assert.ok((await store.byId("acct_ada0000001"))?.suspended);
  assert.equal((await t.get("/admin/api/directory?q=org_northwind01", cookie)).json().results[0].people[0].suspended, true);
  const pause = await t.post("/admin/api/orgs/org_northwind01/pause", { paused: true, proof: await t.proof(cookie, pk) }, cookie);
  assert.equal(pause.statusCode, 200, pause.body);
  assert.ok((await t.h.engine.merchant(proj.merchant.id)).pausedAt);
  assert.equal((await t.get("/admin/api/directory?q=org_northwind01", cookie)).json().results[0].paused, true);
  // the sandbox's owner dashboard has no reviews
  const sandbox = await setup();
  const s = await sandbox.enroll();
  assert.equal((await sandbox.get("/admin/api/reviews", s.cookie)).json().on, false);
});

test("the signer client's Bitcoin payout: amounts read exactly, nothing malformed accepted, 202 is waiting", async () => {
  let answer: [number, unknown] = [200, {}];
  const bodies: string[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    bodies.push(`${new URL(url).pathname} ${String(init.body)}`);
    return new Response(JSON.stringify(answer[1]), { status: answer[0], headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const s = new HttpSigner("https://signer.internal:8443", "k".repeat(32), fetchImpl);
  const { isSignerPending } = await import("@recievr/core");
  const req = { idempotencyKey: "sweep:sess_abc123", chain: "bitcoin" as const, inputs: [{ txid: "ab".repeat(32), vout: 1, amount: 100_000n, address: "bc1qx", index: 4 }], to: "bc1qshop", feeTo: "bc1qfee", feeAmount: 1_000n, maxNetworkFee: 10_000n };
  answer = [200, { txHash: "cd".repeat(32), merchantAmount: "97000", networkFee: "2000" }];
  assert.deepEqual(await s.sweep(req), { txHash: "cd".repeat(32), merchantAmount: 97_000n, networkFee: 2_000n });
  assert.match(bodies.at(-1)!, /^\/v1\/sweep .*"amount":"100000".*"feeAmount":"1000","maxNetworkFee":"10000"/);
  for (const bad of [{ txHash: "0x" + "cd".repeat(32), merchantAmount: "1", networkFee: "1" }, { txHash: "cd".repeat(32), merchantAmount: 97000, networkFee: "2000" }, { txHash: "cd".repeat(32), merchantAmount: "-5", networkFee: "2000" }, { txHash: "cd".repeat(32), merchantAmount: "1e9", networkFee: "2000" }]) {
    answer = [200, bad];
    await assert.rejects(s.sweep(req), /malformed|no valid/);
  }
  answer = [202, { pending: "fees", reason: "network fees are high right now" }];
  await assert.rejects(s.sweep(req), (e: unknown) => isSignerPending(e));
  answer = [400, { error: "output isn't what the request says" }];
  await assert.rejects(s.sweep(req), /isn't what the request says/);
});

test("checks: a payment seen on the network but still not confirmed a day later is flagged, never counted as paid", async () => {
  const t = await setup();
  const { cookie } = await t.enroll();
  const m = await t.h.merchant();
  // The overview reads the wall clock: this checkout was opened 25 hours ago.
  t.h.advance(-25 * 3600_000);
  const s = await t.h.session(m.api_key);
  const usdc = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
  const q = await t.h.app.inject({ method: "POST", url: "/v1/checkout/quote", headers: { "x-checkout-token": s.client_token }, payload: { option_id: `arbitrum:${usdc}`, mode: "deposit" } });
  assert.equal(q.statusCode, 200, q.body);
  await t.h.engine.ingestDeposit("arbitrum", q.json().depositAddress, { txHash: "0x" + "77".repeat(32), logIndex: 0, token: usdc, amount: 25_000_000n, senders: ["0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"], depth: 1, canonical: true, succeeded: true, seenAt: new Date(Date.now() - 25 * 3600_000) });
  await t.h.engine.tick();
  t.h.advance(25 * 3600_000);
  const checks = async () => (await t.get("/admin/api/overview", cookie)).json() as { checks: { unconfirmed: number }; attention: { note: string }[] };
  const later = await checks();
  assert.equal(later.checks.unconfirmed, 1);
  assert.ok(later.attention.some((a) => a.note === "Payment seen but not confirmed after a day"));
  assert.equal((await t.h.engine.recentSessions((await t.h.engine.merchants())[0]!.id, 5))[0]!.state, "confirming", "still not paid");
});

test("local payment disputes: evidence for owners only, and a decision needs a passkey and a reason", async () => {
  const off = await setup();
  const o0 = await off.enroll();
  assert.equal((await off.get("/admin/api/disputes", o0.cookie)).statusCode, 404, "off: no such page");
  const w = await town();
  await w.addPartner(1);
  const t = await setup({ local: w.desk });
  const { cookie, pk } = await t.enroll();
  const o = await w.start();
  await w.desk.arrived("p1", w.notice(o, { sender: "C OKORO" }));
  await w.wait(40 * 60);
  await w.desk.tick();
  assert.equal((await t.get("/admin/api/disputes")).statusCode, 401);
  const [d] = (await t.get("/admin/api/disputes", cookie)).json();
  assert.deepEqual([d.kind, d.arrived.sender, d.checks.name, d.cents, d.call], ["unclear", "C OKORO", "unsure", 2000, null]);
  assert.equal(JSON.stringify(d).includes("reserveSig"), false);
  assert.equal((await t.get("/admin/api/overview", cookie)).json().checks.disputes, 1);
  const url = `/admin/api/disputes/${o.id}/decide`;
  const why = "The bank says it never arrived";
  assert.equal((await t.post(url, { to: "partner", why, proof: "x".repeat(20) }, cookie)).statusCode, 403);
  assert.equal((await t.post(url, { to: "partner", why: "no", proof: await t.proof(cookie, pk) }, cookie)).statusCode, 400);
  assert.equal((await t.post(url, { to: "partner", why, proof: await t.proof(cookie, pk) }, cookie)).statusCode, 200);
  const [after] = (await t.get("/admin/api/disputes", cookie)).json();
  assert.equal(after.decision.by, ME);
  assert.equal(after.call.to, w.contract);
  assert.match(JSON.stringify((await t.get("/admin/api/activity", cookie)).json()), /return to the partner/);
});

test("payment partners: only owners, every change needs a fresh passkey touch, and the key is never shown again", async () => {
  const w = await town();
  const partners = new LocalPartners({ store: w.store, countries: { BR: w.here }, funds: w.fundsOf, pepper: "p".repeat(40), now: w.now });
  const off = await setup();
  const o0 = await off.enroll();
  assert.equal((await off.get("/admin/api/partners", o0.cookie)).statusCode, 404, "off: no such page");

  const t = await setup({ partners });
  const { cookie, pk } = await t.enroll();
  assert.equal((await t.get("/admin/api/partners")).statusCode, 401);
  const who = { name: "Lucia Prado Lima", country: "BR", wallet: ADDR, accounts: [{ method: "pix", bank: "Banco Um", number: "lucia@example.com", holder: "Lucia Prado Lima" }], checked: true };
  const add = async (body: object) => t.post("/admin/api/partners", { ...body, proof: await t.proof(cookie, pk) }, cookie);
  assert.equal((await t.post("/admin/api/partners", { ...who, proof: "x".repeat(40) }, cookie)).statusCode >= 400, true, "a made-up proof");
  assert.equal((await add({ ...who, checked: false })).statusCode, 400, "identity not checked");
  assert.equal((await add({ ...who, accounts: [{ ...who.accounts[0], holder: "Jose Pereira" }] })).statusCode, 400, "someone else's account");
  const r = await add(who);
  assert.equal(r.statusCode, 201, r.body);
  const { id, key } = r.json() as { id: string; key: string };
  assert.equal((await partners.bySecret(key))?.id, id);
  assert.equal((await add(who)).statusCode, 400, "the same wallet twice");

  const list = await t.get("/admin/api/partners", cookie);
  assert.ok(!list.body.includes(key) && !list.body.includes("keyHash"), "neither the key nor its hash is ever sent again");
  const change = async (path: string, body: object, proof?: string) => t.post(`/admin/api/partners/${id}/${path}`, { ...body, proof: proof ?? (await t.proof(cookie, pk)) }, cookie);
  const once = await t.proof(cookie, pk);
  assert.equal((await change("change", { limitCents: 25_000 }, once)).statusCode, 200);
  assert.equal((await change("change", { limitCents: null }, once)).statusCode, 403, "one touch, one change");
  assert.equal((await w.store.partner(id))?.limitCents, 25_000);
  const fresh = (await change("key", {})).json() as { key: string };
  assert.equal(await partners.bySecret(key), null, "the old key stops at once");
  assert.equal((await partners.bySecret(fresh.key))?.id, id);
  assert.equal((await change("change", { status: "removed" })).statusCode, 200);
  assert.equal(await partners.bySecret(fresh.key), null);
  assert.ok((await change("change", { status: "active" })).statusCode >= 400, "removed stays removed");
});

test("PEN: an owner dashboard left open signs out after 30 minutes, though it keeps refreshing itself", async () => {
  const t = await setup();
  const { cookie } = await t.enroll();
  const ask = (away: boolean) => t.app.inject({ url: "/admin/api/overview", headers: { cookie, ...(away ? { "x-recievr-away": "1" } : {}) } });
  t.tick(20 * 60_000);
  assert.equal((await ask(false)).statusCode, 200);
  t.tick(20 * 60_000);
  assert.equal((await ask(true)).statusCode, 200);
  t.tick(11 * 60_000);
  assert.equal((await ask(true)).statusCode, 401);
});
