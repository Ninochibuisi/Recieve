/** The gateway in front of live and sandbox: every request to exactly one, unknown credentials refused. */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { test } from "node:test";
import { createGateway, routeFor } from "../src/gateway.js";
import { harness } from "./harness.js";

const K = (env: string, kind = "sk") => `Bearer rc${kind}_${env}_abcdefghijkl_${"a".repeat(43)}`;

test("routes by credential and fails closed", () => {
  assert.deepEqual(routeFor("POST", "/v1/sessions", { authorization: K("live") }), { to: "live" });
  assert.deepEqual(routeFor("POST", "/v1/sessions", { authorization: K("test") }), { to: "sandbox" });
  assert.deepEqual(routeFor("GET", "/v1/sessions/x", { authorization: K("test", "rk") }), { to: "sandbox" });
  assert.deepEqual(routeFor("GET", "/v1/checkout", { "x-checkout-token": "cs_test_" + "b".repeat(38) }), { to: "sandbox" });
  assert.deepEqual(routeFor("GET", "/v1/checkout", { "x-checkout-token": "cs_" + "b".repeat(43) }), { to: "live" });
  assert.deepEqual(routeFor("GET", "/l/plinkt_abcdefgh", {}), { to: "sandbox" }, "a test payment link");
  assert.deepEqual(routeFor("GET", "/l/plink_abcdefgh", {}), { to: "live" }, "a live payment link never falls back to the sandbox");
  for (const method of ["GET", "POST"]) {
    assert.deepEqual(routeFor(method, "/r/sess_abcdefgh.rfdt_abcdefgh.secret", {}), { to: "sandbox" }, "a test refund link");
    assert.deepEqual(routeFor(method, "/p/sess_abcdefgh.prft_secret", {}), { to: "sandbox" }, "a test proof");
    assert.deepEqual(routeFor(method, "/img/imgt_abcdefgh", {}), { to: "sandbox" }, "a test picture");
    assert.deepEqual(routeFor(method, "/img/img_abcdefgh", {}), { to: "live" }, "a live picture");
    assert.deepEqual(routeFor(method, "/i/mer_abcdefgh.inct_abcdefgh.secret", {}), { to: "sandbox" }, "a test income record");
    assert.deepEqual(routeFor(method, "/i/mer_abcdefgh.inc_abcdefgh.secret", {}), { to: "live" }, "a live income record");
    assert.deepEqual(routeFor(method, "/p/sess_abcdefgh.prf_secret", {}), { to: "live" }, "a live proof is only ever answered by live");
    assert.deepEqual(routeFor(method, "/r/sess_abcdefgh.rfd_abcdefgh.secret", {}), { to: "live" }, "a live refund link never falls back to the sandbox");
  }
  assert.deepEqual(routeFor("GET", "/pay?session=x", {}), { to: "live", shared: true });
  assert.deepEqual(routeFor("GET", "/assets/index-abc.js", {}), { to: "live", shared: true });
  assert.deepEqual(routeFor("OPTIONS", "/v1/checkout", {}), { to: "live", shared: true });
  assert.deepEqual(routeFor("GET", "/readyz", {}), { to: "live" });
  assert.deepEqual(routeFor("POST", "/pay", {}), { to: "live" });
  for (const bad of ["Bearer rcsk_prod_x", "Basic abc", "Bearer ", "rcsk_test_abc", K("test") + " extra"]) assert.ok("refuse" in routeFor("GET", "/v1/balance", { authorization: bad }), bad);
  assert.ok("refuse" in routeFor("GET", "/v1/balance", {}));
  assert.ok("refuse" in routeFor("GET", "/v1/test/sessions/x/simulate", {}));
  assert.ok("refuse" in routeFor("GET", "/v1/checkout", { "x-checkout-token": "cs_short" }));
  assert.ok("refuse" in routeFor("GET", "/v1/checkout", { authorization: K("live"), "x-checkout-token": "cs_" + "b".repeat(43) }));
  assert.ok("refuse" in routeFor("GET", "/v1/balance", { authorization: [K("live"), K("test")] }));
});

test("a test key and a test checkout reach the sandbox; live never sees them", async () => {
  const live = await harness({ livemode: true });
  const sandbox = await harness({ sandbox: true });
  const seen: string[] = [];
  await live.app.listen({ port: 0, host: "127.0.0.1" });
  live.app.server.on("request", (req: { url?: string }) => void seen.push(`live ${req.url}`));
  await sandbox.app.listen({ port: 0, host: "127.0.0.1" });
  const port = (a: { server: { address(): unknown } }) => (a.server.address() as { port: number }).port;
  const gw: Server = createGateway({ live: `http://127.0.0.1:${port(live.app)}`, sandbox: `http://127.0.0.1:${port(sandbox.app)}` });
  await new Promise<void>((r) => gw.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(gw.address() as { port: number }).port}`;
  try {
    const m = await sandbox.merchant();
    const auth = { authorization: `Bearer ${m.api_key}`, "content-type": "application/json" };
    const created = await fetch(`${base}/v1/sessions`, { method: "POST", headers: { ...auth, "idempotency-key": "gateway-test-1" }, body: JSON.stringify({ amount_cents: 2500, reference: "gw" }) });
    assert.equal(created.status, 201, await created.clone().text());
    const s = (await created.json()) as { id: string; client_token: string };
    assert.match(s.client_token, /^cs_test_/);
    const sim = await fetch(`${base}/v1/test/sessions/${s.id}/simulate`, { method: "POST", headers: auth, body: JSON.stringify({ outcome: "paid" }) });
    assert.equal(sim.status, 200);
    assert.equal(((await sim.json()) as { state: string }).state, "settled");
    const view = await fetch(`${base}/v1/checkout`, { headers: { "x-checkout-token": s.client_token } });
    assert.equal(view.status, 200);
    assert.equal(((await view.json()) as { testMode?: boolean }).testMode, true);
    assert.deepEqual(seen, [], "the live server saw a test request");

    // No key: refused at the gateway, neither server sees it.
    const none = await fetch(`${base}/v1/balance`);
    assert.equal(none.status, 401);
    assert.deepEqual(seen, []);

    // A live key and a live checkout go to live.
    seen.length = 0;
    const lm = await live.merchant(undefined, undefined, { single_address: true });
    assert.match(lm.api_key, /^rcsk_live_/);
    const lc = await fetch(`${base}/v1/sessions`, { method: "POST", headers: { authorization: `Bearer ${lm.api_key}`, "content-type": "application/json", "idempotency-key": "gateway-test-2" }, body: JSON.stringify({ amount_cents: 2500, reference: "gw-live" }) });
    assert.equal(lc.status, 201);
    const ls = (await lc.json()) as { client_token: string };
    assert.doesNotMatch(ls.client_token, /^cs_test_/);
    const lv = await fetch(`${base}/v1/checkout`, { headers: { "x-checkout-token": ls.client_token } });
    assert.equal(((await lv.json()) as { testMode?: boolean }).testMode, undefined);
    assert.equal(seen.length, 2);
    // The sandbox key on live, sent straight past the gateway, is refused too.
    const direct = await fetch(`http://127.0.0.1:${port(live.app)}/v1/balance`, { headers: { authorization: `Bearer ${m.api_key}` } });
    assert.equal(direct.status, 401);
  } finally {
    await new Promise((r) => gw.close(r));
    await live.app.close();
    await sandbox.app.close();
  }
});

test("a live engine refuses a test key before looking anything up", async () => {
  const h = await harness({ livemode: true });
  const r = await h.app.inject({ method: "GET", url: "/v1/balance", headers: { authorization: K("test") } });
  assert.equal(r.statusCode, 401);
});

test("a dead upstream is a 502, never the other server", async () => {
  const dead = createServer();
  await new Promise<void>((r) => dead.listen(0, "127.0.0.1", r));
  const deadPort = (dead.address() as { port: number }).port;
  await new Promise((r) => dead.close(r));
  const other = createServer((_q, s) => s.end("wrong"));
  await new Promise<void>((r) => other.listen(0, "127.0.0.1", r));
  const gw = createGateway({ live: `http://127.0.0.1:${deadPort}`, sandbox: `http://127.0.0.1:${(other.address() as { port: number }).port}` });
  await new Promise<void>((r) => gw.listen(0, "127.0.0.1", r));
  try {
    const r = await fetch(`http://127.0.0.1:${(gw.address() as { port: number }).port}/v1/balance`, { headers: { authorization: K("live") } });
    assert.equal(r.status, 502);
  } finally {
    await new Promise((r) => gw.close(r));
    await new Promise((r) => other.close(r));
  }
  assert.throws(() => createGateway({ live: "http://127.0.0.1:1", sandbox: "http://127.0.0.1:1" }));
});

test("the checkout page, assets and preflights come from the sandbox while live is down; keyed calls never do", async () => {
  const dead = createServer();
  await new Promise<void>((r) => dead.listen(0, "127.0.0.1", r));
  const deadPort = (dead.address() as { port: number }).port;
  await new Promise((r) => dead.close(r));
  const hits: string[] = [];
  const sandbox = createServer((q, s) => {
    hits.push(`${q.method} ${q.url}`);
    s.end("sandbox page");
  });
  await new Promise<void>((r) => sandbox.listen(0, "127.0.0.1", r));
  const gw = createGateway({ live: `http://127.0.0.1:${deadPort}`, sandbox: `http://127.0.0.1:${(sandbox.address() as { port: number }).port}` });
  await new Promise<void>((r) => gw.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(gw.address() as { port: number }).port}`;
  try {
    const page = await fetch(`${base}/?session=sess_abc12345`);
    assert.equal(page.status, 200);
    assert.equal(await page.text(), "sandbox page");
    const asset = await fetch(`${base}/assets/index-abc.js`);
    assert.equal(asset.status, 200);
    const pre = await fetch(`${base}/v1/checkout`, { method: "OPTIONS" });
    assert.equal(pre.status, 200);
    // Health checks, keyed calls and checkout calls with a live token stay with live and fail.
    assert.equal((await fetch(`${base}/readyz`)).status, 502);
    assert.equal((await fetch(`${base}/v1/balance`, { headers: { authorization: K("live") } })).status, 502);
    assert.equal((await fetch(`${base}/v1/checkout`, { headers: { "x-checkout-token": "cs_" + "b".repeat(43) } })).status, 502);
    assert.equal((await fetch(`${base}/pay`, { method: "POST", body: "x" })).status, 502);
    assert.deepEqual(hits, ["GET /?session=sess_abc12345", "GET /assets/index-abc.js", "OPTIONS /v1/checkout"]);
  } finally {
    await new Promise((r) => gw.close(r));
    await new Promise((r) => sandbox.close(r));
  }
});

test("a 503 from live sends the page to the sandbox, and a healthy live keeps it", async () => {
  let liveStatus = 503;
  const live = createServer((_q, s) => {
    s.statusCode = liveStatus;
    s.end("live");
  });
  const sandbox = createServer((_q, s) => s.end("sandbox"));
  for (const srv of [live, sandbox]) await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (s: Server) => (s.address() as { port: number }).port;
  const gw = createGateway({ live: `http://127.0.0.1:${port(live)}`, sandbox: `http://127.0.0.1:${port(sandbox)}`, liveDownMs: 0 });
  await new Promise<void>((r) => gw.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${port(gw)}`;
  try {
    assert.equal(await (await fetch(`${base}/pay`)).text(), "sandbox");
    liveStatus = 200;
    assert.equal(await (await fetch(`${base}/pay`)).text(), "live");
  } finally {
    for (const srv of [gw, live, sandbox]) await new Promise((r) => srv.close(r));
  }
});
