/** The owner dashboard's server, attacked and used, on real stores. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { toChecksumAddress } from "@covanto/core";
import { AesGcmSealer, type SqlClient } from "@covanto/engine";
import { buildAdminServer } from "../src/admin-server.js";
import { OwnerAuth, OwnerStore, setUpOwner, totp, unbase32 } from "../src/owner.js";
import { harness } from "./harness.js";

function pglite(db: PGlite): SqlClient {
  const wrap = (q: Pick<PGlite, "query">): SqlClient => ({
    query: (text, params) => q.query(text, params ?? []) as never,
    transaction: (fn) => db.transaction((tx) => fn(wrap(tx as unknown as PGlite))),
  });
  return wrap(db);
}

const HOST = "127.0.0.1:8788";
const ADDR = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";

async function setup() {
  const h = await harness();
  const db = new PGlite();
  const owner = new OwnerStore(pglite(db), new AesGcmSealer([["k1", randomBytes(32)]]));
  await owner.migrate();
  const creds = await setUpOwner(owner);
  let now = Date.now();
  const auth = new OwnerAuth(owner, () => now);
  const app = buildAdminServer({ engine: h.engine, payouts: h.payouts, auth, owner, secure: false });
  await app.ready();
  const code = (offset = 0) => totp(unbase32(creds.totpSecret), Math.floor(now / 30_000) + offset);
  const post = (url: string, payload: unknown, cookie = "", extra: Record<string, string> = {}) =>
    app.inject({ method: "POST", url, payload: payload as object, headers: { host: HOST, "x-covanto-admin": "1", cookie, ...extra } });
  const get = (url: string, cookie = "") => app.inject({ method: "GET", url, headers: { host: HOST, cookie } });
  const login = async () => {
    const r = await post("/admin/api/login", { password: creds.password, code: code() });
    assert.equal(r.statusCode, 200, r.body);
    return String(r.headers["set-cookie"]).split(";")[0] as string;
  };
  return { h, db, app, creds, code, post, get, login, tick: (ms: number) => (now += ms) };
}

test("sign-in needs the password and a fresh code; a code can't be used twice; guessing is cut off", async () => {
  const t = await setup();
  assert.equal((await t.post("/admin/api/login", { password: "wrong", code: t.code() })).statusCode, 401);
  assert.equal((await t.post("/admin/api/login", { password: t.creds.password, code: "000000" === t.code() ? "111111" : "000000" })).statusCode, 401);
  const ok = await t.post("/admin/api/login", { password: t.creds.password, code: t.code() });
  assert.equal(ok.statusCode, 200);
  const cookie = String(ok.headers["set-cookie"]);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  // the same code again (someone watching over a shoulder) is refused
  assert.equal((await t.post("/admin/api/login", { password: t.creds.password, code: t.code() })).statusCode, 401);
  // five tries from one address, then locked out even with the right answer
  for (let i = 0; i < 4; i++) await t.post("/admin/api/login", { password: "guess", code: "123456" });
  t.tick(30_000);
  const locked = await t.post("/admin/api/login", { password: t.creds.password, code: t.code() });
  assert.equal(locked.statusCode, 429);
  assert.ok(locked.headers["retry-after"]);
});

test("nothing is readable without a session, and sessions expire when idle", async () => {
  const t = await setup();
  for (const u of ["/admin/api/overview", "/admin/api/projects", "/admin/api/activity", "/admin/api/projects/mer_000000000001"]) assert.equal((await t.get(u)).statusCode, 401, u);
  assert.equal((await t.get("/admin/api/projects", "covanto_owner=forged-token")).statusCode, 401);
  const c = await t.login();
  assert.equal((await t.get("/admin/api/projects", c)).statusCode, 200);
  t.tick(31 * 60_000);
  assert.equal((await t.get("/admin/api/projects", c)).statusCode, 401);
});

test("changes from another site are refused (no cross-site request forgery)", async () => {
  const t = await setup();
  const c = await t.login();
  const body = { name: "Evil", domain: "evil.example", webhookUrl: "https://evil.example/h", allowedOrigins: ["https://evil.example"], chain: "arbitrum", symbol: "USDC", address: ADDR, code: t.code() };
  const noHeader = await t.app.inject({ method: "POST", url: "/admin/api/projects", payload: body, headers: { host: HOST, cookie: c } });
  assert.equal(noHeader.statusCode, 403);
  const otherOrigin = await t.post("/admin/api/projects", body, c, { origin: "https://evil.example" });
  assert.equal(otherOrigin.statusCode, 403);
  assert.equal(JSON.parse((await t.get("/admin/api/projects", c)).body).length, 0);
});

test("adding a project needs a fresh code; secrets are shown once and never readable again", async () => {
  const t = await setup();
  const c = await t.login();
  const body = { name: "Senfive", domain: "senfive.com", webhookUrl: "https://senfive.com/api/covanto", allowedOrigins: ["https://senfive.com"], chain: "arbitrum", symbol: "USDC", address: ADDR };
  assert.equal((await t.post("/admin/api/projects", { ...body, code: "999999" === t.code() ? "888888" : "999999" }, c)).statusCode, 401);
  const r = await t.post("/admin/api/projects", { ...body, code: t.code() }, c);
  assert.equal(r.statusCode, 201, r.body);
  const created = r.json() as { project: { id: string }; apiKey: string; webhookSecret: string };
  assert.match(created.apiKey, /^cvsk_test_/);
  // the project works with its key
  const session = await t.h.session(created.apiKey);
  assert.ok(session.id);
  // and the dashboard never shows the secrets again
  const detail = (await t.get(`/admin/api/projects/${created.project.id}`, c)).body;
  const list = (await t.get("/admin/api/projects", c)).body;
  for (const text of [detail, list]) {
    assert.ok(!text.includes(created.apiKey.slice(-20)));
    assert.ok(!text.includes(created.webhookSecret.slice(-20)));
    assert.ok(!text.includes('"hash"'));
  }
  assert.equal(JSON.parse(detail).sessions.length, 1);
});

test("settlement changes: look-alikes refused, new addresses wait 24 hours, all logged", async () => {
  const t = await setup();
  const c = await t.login();
  const r = await t.post("/admin/api/projects", { name: "Shop", domain: "shop.example", webhookUrl: "https://shop.example/h", allowedOrigins: ["https://shop.example"], chain: "arbitrum", symbol: "USDC", address: ADDR, code: t.code() }, c);
  const id = (r.json() as { project: { id: string } }).project.id;
  // same start and end as the current address: the address-poisoning pattern
  const bad = await t.post(`/admin/api/projects/${id}/settlement`, { address: toChecksumAddress(`0x90f79bf6${"a".repeat(25)}e93b906`), code: t.code() }, c);
  assert.equal(bad.statusCode, 400);
  assert.match(bad.body, /looks like the current one/);
  const good = await t.post(`/admin/api/projects/${id}/settlement`, { address: "0x976EA74026E726554dB657fA54763abd0C3a0aa9", code: t.code() }, c);
  assert.equal(good.statusCode, 200, good.body);
  const usable = new Date((good.json() as { settlement: { usableFrom: string } }).settlement.usableFrom).getTime();
  assert.ok(usable - Date.now() > 23 * 3600_000);
  const log = (await t.get("/admin/api/activity", c)).json() as { action: string }[];
  assert.ok(log.some((e) => e.action === "settlement address changed"));
  assert.ok(log.some((e) => e.action === "project added"));
  // the log is encrypted at rest
  const raw = JSON.stringify((await t.db.query("select * from covanto_audit")).rows);
  assert.ok(!raw.includes("settlement") && !raw.includes("976EA740"));
});

test("replacing a key stops the old one at once; pausing stops new checkouts", async () => {
  const t = await setup();
  const c = await t.login();
  const r = await t.post("/admin/api/projects", { name: "App", domain: "app.example", webhookUrl: "https://app.example/h", allowedOrigins: ["https://app.example"], chain: "arbitrum", symbol: "USDC", address: ADDR, code: t.code() }, c);
  const { project, apiKey } = r.json() as { project: { id: string }; apiKey: string };
  const rot = await t.post(`/admin/api/projects/${project.id}/rotate-key`, { code: t.code() }, c);
  const fresh = (rot.json() as { apiKey: string }).apiKey;
  const old = await t.h.app.inject({ method: "POST", url: "/v1/sessions", headers: { authorization: `Bearer ${apiKey}`, "idempotency-key": "after-rotate-1" }, payload: { amount_cents: 500, reference: "x" } });
  assert.equal(old.statusCode, 401);
  assert.ok((await t.h.session(fresh)).id);
  await t.post(`/admin/api/projects/${project.id}/pause`, { paused: true, code: t.code() }, c);
  const paused = await t.h.app.inject({ method: "POST", url: "/v1/sessions", headers: { authorization: `Bearer ${fresh}`, "idempotency-key": "after-pause-1" }, payload: { amount_cents: 500, reference: "y" } });
  assert.equal(paused.statusCode, 401);
  await t.post(`/admin/api/projects/${project.id}/pause`, { paused: false, code: t.code() }, c);
  assert.ok((await t.h.session(fresh)).id);
  const ws = await t.post(`/admin/api/projects/${project.id}/rotate-webhook-secret`, { code: t.code() }, c);
  assert.match((ws.json() as { webhookSecret: string }).webhookSecret, /^whsec_/);
  const overview = (await t.get("/admin/api/overview", c)).json() as { projects: number; payments24h: number };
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
