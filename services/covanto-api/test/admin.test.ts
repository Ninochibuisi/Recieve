/** The owner dashboard's server, attacked and used, on real stores, with real passkey checks. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { toChecksumAddress } from "@covanto/core";
import { AesGcmSealer, type SqlClient } from "@covanto/engine";
import { buildAdminServer } from "../src/admin-server.js";
import { addOwner, newEnrollLink, OwnerAuth, OwnerStore, totp, unbase32, type NewOwner } from "../src/owner.js";
import { harness } from "./harness.js";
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

async function setup() {
  const h = await harness();
  const db = new PGlite();
  const owner = new OwnerStore(pglite(db), new AesGcmSealer([["k1", randomBytes(32)]]));
  await owner.migrate();
  let now = Date.now();
  const sent: { to: string[]; subject: string }[] = [];
  const auth = new OwnerAuth(owner, { origin: ORIGIN, rpID: RP, rpName: "Covanto" }, { send: async (to, subject) => void sent.push({ to, subject }) }, () => now);
  const app = buildAdminServer({ engine: h.engine, payouts: h.payouts, auth, owner });
  await app.ready();
  let ip = 1;
  const post = (url: string, payload: unknown, cookie = "", extra: Record<string, string> = {}) => {
    const { ip: from, ...headers } = extra;
    return app.inject({ method: "POST", url, payload: payload as object, remoteAddress: from ?? "10.0.0.1", headers: { origin: ORIGIN, "x-covanto-admin": "1", cookie, ...headers } });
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

const project = (extra: Record<string, unknown> = {}) => ({ name: "Senfive", domain: "senfive.com", webhookUrl: "https://senfive.com/api/covanto", allowedOrigins: ["https://senfive.com"], chain: "arbitrum", symbol: "USDC", address: ADDR, ...extra });

/* ---------- getting in ---------- */

test("the setup link registers a passkey once, then is dead; links expire after 30 minutes", async () => {
  const t = await setup();
  const { creds, cookie } = await t.enroll();
  assert.match(cookie, /^__Host-covanto_owner=/);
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

test("guessing is cut off per address, then for everyone", async () => {
  const t = await setup();
  const { pk } = await t.enroll();
  const stranger = new SoftPasskey(ORIGIN, RP);
  for (let i = 0; i < 5; i++) assert.equal((await t.login(stranger, ME, "10.9.9.9")).statusCode, 401);
  const locked = await t.login(pk, ME, "10.9.9.9");
  assert.equal(locked.statusCode, 429);
  assert.ok(locked.headers["retry-after"]);
  assert.equal((await t.login(pk, ME, "10.8.8.8")).statusCode, 200);
  for (let i = 0; i < 20; i++) await t.login(stranger, ME, `10.7.7.${i}`);
  assert.equal((await t.login(pk, ME, "10.6.6.6")).statusCode, 429);
});

test("at most two owners; owner emails are encrypted at rest", async () => {
  const t = await setup();
  await addOwner(t.owner, ME);
  await addOwner(t.owner, "second@example.com");
  await assert.rejects(addOwner(t.owner, "third@example.com"), /at most 2/);
  await assert.rejects(addOwner(t.owner, ME.toUpperCase()), /already an owner/);
  const raw = JSON.stringify((await t.db.query("select * from covanto_owners")).rows);
  assert.ok(!raw.includes("example.com") && !raw.includes("owner@"));
});

/* ---------- once in ---------- */

test("nothing is readable without a session; idle sessions end; a removed owner is out", async () => {
  const t = await setup();
  for (const u of ["/admin/api/overview", "/admin/api/projects", "/admin/api/activity", "/admin/api/security", "/admin/api/projects/mer_000000000001"]) assert.equal((await t.get(u)).statusCode, 401, u);
  assert.equal((await t.get("/admin/api/projects", "__Host-covanto_owner=forged")).statusCode, 401);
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
  assert.equal((await t.app.inject({ method: "POST", url: "/admin/api/projects", payload: body, headers: { "x-covanto-admin": "1", cookie } })).statusCode, 403);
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
  assert.match(created.apiKey, /^cvsk_test_/);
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
  const raw = JSON.stringify((await t.db.query("select * from covanto_audit")).rows);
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
