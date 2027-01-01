/**
 * Build plan M4, "done when": a flood of 5,000 abusive requests a second at
 * sign-up, sign-in and recovery, from addresses that change on every request,
 * while real people keep signing in with their passkeys. Real sign-in must
 * stay under 300 ms at the 95th percentile.
 *
 *   pnpm --filter @recievr/api load:shield            (30 s of flood)
 *   LOAD_RATE=5000 LOAD_SECONDS=30 LOAD_USERS=20 ...   (to change it)
 *   LOAD_DATABASE_URL=postgres://...                   (an empty database to use; else one in-process)
 *   LOAD_SERVERS=2                                     (server processes in turn on one port; needs the database)
 *
 * Three kinds of process, so none of them steals the others' time:
 *  - the merchant server, exactly as `buildAppServer` builds it, with the
 *    shield, its accounts in an in-process Postgres, behind a trusted proxy
 *    header so each request can claim a different address;
 *  - attackers, each sending its share on a fixed schedule whether or not
 *    answers come back (a request that can't be sent on time is counted as
 *    not sent, never quietly skipped);
 *  - this process: real people, each on their own network with the browser
 *    they signed up on, signing in (options, passkey, finish) every 4 s.
 *
 * The sign-in time is the whole of it: both requests and the passkey.
 */
import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import cluster from "node:cluster";
import { randomBytes, randomInt } from "node:crypto";
import http from "node:http";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const ORIGIN = "https://app.pay.example.com";
const RP = "app.pay.example.com";
const SELF = fileURLToPath(import.meta.url);
const mode = process.argv[2] ?? "main";

type Msg = { lag?: string; port?: number; code?: { to: string; code: string }; stats?: AttackStats };
type AttackStats = { planned: number; sent: number; notSent: number; done: number; errors: number; status: Record<string, number> };

/** One POST; resolves with status, headers and body. */
function post(agent: http.Agent, port: number, path: string, body: unknown, headers: Record<string, string>) {
  const data = JSON.stringify(body);
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path, method: "POST", agent, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data), origin: ORIGIN, "x-recievr-app": "1", ...headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(data);
  });
}

const lagText = (h: ReturnType<typeof monitorEventLoopDelay>) => `p50 ${(h.percentile(50) / 1e6).toFixed(1)} ms, p99 ${(h.percentile(99) / 1e6).toFixed(1)} ms, max ${(h.max / 1e6).toFixed(1)} ms`;

// ---------------------------------------------------------------- the server
/**
 * With LOAD_SERVERS above 1: that many server processes on one port, handed
 * connections in turn (as a load balancer would), sharing one Postgres, one
 * data key and one shield key. This process only relays messages.
 */
async function servers(n: number) {
  if (!process.env.LOAD_DATABASE_URL) throw new Error("several servers need LOAD_DATABASE_URL, a database they can share");
  const { AesGcmSealer } = await import("@recievr/engine");
  const { AccountStore } = await import("../src/accounts.js");
  const { pgClient } = await import("../src/runtime.js");
  const key = randomBytes(32).toString("hex");
  await new AccountStore(pgClient(process.env.LOAD_DATABASE_URL), new AesGcmSealer([["k1", Buffer.from(key, "hex")]]), "load-pepper-".repeat(4)).migrate();
  const free = http.createServer();
  const port = await new Promise<number>((r) => free.listen(0, "127.0.0.1", () => r((free.address() as { port: number }).port)));
  await new Promise((r) => free.close(r));
  const env = { LOAD_WORKER: "1", LOAD_PORT: String(port), LOAD_KEY: key, LOAD_SHIELD_KEY: randomBytes(32).toString("hex") };
  const workers = Array.from({ length: n }, () => cluster.fork(env));
  let listening = 0;
  let lags: string[] = [];
  for (const w of workers)
    w.on("message", (m: Msg) => {
      if (m.port && ++listening === n) process.send?.({ port } satisfies Msg);
      if (m.code) process.send?.(m);
      if (m.lag && lags.push(m.lag) === n) {
        process.send?.({ lag: lags.map((l, i) => `[server ${i + 1}] ${l}`).join("\n  ") } satisfies Msg);
        lags = [];
      }
    });
  process.on("message", (m: string) => {
    for (const w of workers) w.send(m);
    if (m === "stop") void Promise.all(workers.map((w) => new Promise((r) => w.once("exit", r)))).then(() => process.exit(0));
  });
}

async function server() {
  const n = Number(process.env.LOAD_SERVERS ?? 1);
  if (n > 1 && cluster.isPrimary) return servers(n);
  const worker = process.env.LOAD_WORKER === "1";
  const { PGlite } = await import("@electric-sql/pglite");
  const { AesGcmSealer } = await import("@recievr/engine");
  const { Accounts, AccountStore } = await import("../src/accounts.js");
  const { buildAppServer } = await import("../src/app-server.js");
  const { pgClient, pgliteClient } = await import("../src/runtime.js");
  const { Shield } = await import("../src/shield.js");
  const { harness } = await import("../test/harness.js");
  const h = await harness({ sandbox: true });
  // A real Postgres in its own process, as in production, when given one; else one inside this process.
  const db = process.env.LOAD_DATABASE_URL ? pgClient(process.env.LOAD_DATABASE_URL) : pgliteClient(new PGlite());
  const store = new AccountStore(db, new AesGcmSealer([["k1", worker ? Buffer.from(process.env.LOAD_KEY!, "hex") : randomBytes(32)]]), "load-pepper-".repeat(4));
  if (!worker) await store.migrate();
  const accounts = new Accounts(
    store,
    { origin: ORIGIN, rpID: RP, rpName: "Recievr" },
    {
      send: async (to, subject) => {
        // Only the real people's codes are passed on; the flood's go nowhere.
        const code = subject.match(/\d{6}/)?.[0];
        if (code && to[0] && to.some((t) => t.endsWith("@real.example"))) process.send?.({ code: { to: to[0], code } } satisfies Msg);
      },
    },
  );
  const app = buildAppServer({ publicUrl: "https://pay.example", engine: h.engine, payouts: h.payouts, accounts, shield: new Shield(Date.now, worker ? Buffer.from(process.env.LOAD_SHIELD_KEY!, "hex") : randomBytes(32)), trustProxy: true });
  // How long the people's own requests spend inside the server, to tell server time from waiting to be read.
  const inside: number[] = [];
  const began = new WeakMap<object, number>();
  app.addHook("onRequest", async (req) => void (String(req.headers["x-forwarded-for"]).startsWith("192.168.") && began.set(req, performance.now())));
  app.addHook("onResponse", async (req) => {
    const t = began.get(req);
    if (t !== undefined) inside.push(performance.now() - t);
  });
  await app.listen({ port: worker ? Number(process.env.LOAD_PORT) : 0, host: "127.0.0.1" });
  const lag = monitorEventLoopDelay({ resolution: 10 });
  lag.enable();
  process.on("message", (m: string) => {
    if (m === "lag") {
      const xs = [...inside].sort((a, b) => a - b);
      const q = (f: number) => (xs[Math.min(xs.length - 1, Math.ceil(f * xs.length) - 1)] ?? 0).toFixed(1);
      process.send?.({ lag: `${lagText(lag)}; the people's requests inside the server: p50 ${q(0.5)} ms, p95 ${q(0.95)} ms, max ${q(1)} ms` } satisfies Msg);
    }
    if (m === "reset") {
      lag.reset();
      inside.length = 0;
    }
    if (m === "stop") void app.close().then(() => process.exit(0));
  });
  process.send?.({ port: (app.server.address() as { port: number }).port } satisfies Msg);
}

// ---------------------------------------------------------------- an attacker
async function attacker() {
  const port = Number(process.argv[3]);
  const rate = Number(process.argv[4]);
  const seconds = Number(process.argv[5]);
  const agent = new http.Agent({ keepAlive: true, maxSockets: 256 });
  const MAX_IN_FLIGHT = 4096;
  const s: AttackStats = { planned: 0, sent: 0, notSent: 0, done: 0, errors: 0, status: {} };
  let inFlight = 0;
  // A different address every time: IPv4 from anywhere, or a fresh IPv6 /64.
  const addr = () =>
    randomInt(3) === 0
      ? `2001:db8:${randomInt(65536).toString(16)}:${randomInt(65536).toString(16)}::${randomInt(65536).toString(16)}`
      : `${randomInt(1, 224)}.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`;
  const victim = () => `${randomBytes(5).toString("hex")}@${randomInt(2) ? "gmail.com" : "northwind.example"}`;
  const one = () => {
    const r = randomInt(100);
    const ip = addr();
    const h: Record<string, string> = { "x-forwarded-for": ip };
    if (r < 35) return post(agent, port, "/app/api/login/options", { email: victim() }, h); // stuffing
    if (r < 65) return post(agent, port, "/app/api/signup/verify", { email: victim(), code: String(randomInt(1_000_000)).padStart(6, "0") }, h); // guessing codes
    if (r < 75) return post(agent, port, "/app/api/recover/code", { email: victim() }, h);
    if (r < 85) return post(agent, port, "/app/api/login/finish", { flow: randomBytes(16).toString("base64url"), response: { id: "x", rawId: "x", type: "public-key", response: { clientDataJSON: "x", authenticatorData: "x", signature: "x" }, clientExtensionResults: {} } }, h);
    if (r < 95) return post(agent, port, "/app/api/login/options", { email: victim() }, { ...h, "x-recievr-work": `${Date.now() + 60_000}.16.${randomBytes(12).toString("base64url")}.${randomBytes(32).toString("base64url")}:${randomInt(1e9)}` }); // forged work
    return post(agent, port, "/app/api/signup/start", { email: victim() }, h);
  };
  const start = Date.now();
  const end = start + seconds * 1000;
  await new Promise<void>((resolve) => {
    const tick = () => {
      const now = Date.now();
      if (now >= end) return resolve();
      // Whatever the schedule says should have gone by now.
      const due = Math.floor(((now - start) / 1000) * rate) - s.planned;
      for (let i = 0; i < due; i++) {
        s.planned++;
        if (inFlight >= MAX_IN_FLIGHT) {
          s.notSent++;
          continue;
        }
        s.sent++;
        inFlight++;
        one().then(
          (r) => {
            s.status[r.status] = (s.status[r.status] ?? 0) + 1;
            s.done++;
          },
          () => void s.errors++,
        ).finally(() => void inFlight--);
      }
      setTimeout(tick, 5);
    };
    tick();
  });
  // Let the last answers land, briefly.
  const wait = Date.now() + 3000;
  while (inFlight > 0 && Date.now() < wait) await new Promise((r) => setTimeout(r, 50));
  process.send?.({ stats: s } satisfies Msg);
  agent.destroy();
  process.exit(0);
}

// ---------------------------------------------------------------- real people
async function main() {
  const { SoftPasskey } = await import("../test/soft-passkey.js");
  const RATE = Number(process.env.LOAD_RATE ?? 5000);
  const SECONDS = Number(process.env.LOAD_SECONDS ?? 30);
  const USERS = Number(process.env.LOAD_USERS ?? 20);
  const ATTACKERS = Number(process.env.LOAD_ATTACKERS ?? 2);

  const codes = new Map<string, string>();
  let serverLag = "";
  const srv = fork(SELF, ["server"], { stdio: ["ignore", "inherit", "inherit", "ipc"], ...(process.env.LOAD_PROF ? { execArgv: [...process.execArgv, "--cpu-prof", `--cpu-prof-dir=${process.env.LOAD_PROF}`] } : process.env.LOAD_GC ? { execArgv: [...process.execArgv, "--trace-gc"] } : {}) });
  const port = await new Promise<number>((resolve, reject) => {
    srv.on("message", (m: Msg) => {
      if (m.port) resolve(m.port);
      if (m.code) codes.set(m.code.to, m.code.code);
      if (m.lag) serverLag = m.lag;
    });
    srv.on("exit", (c) => reject(new Error(`server exited ${c}`)));
  });
  const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
  const codeFor = async (email: string) => {
    for (let i = 0; i < 100 && !codes.has(email); i++) await new Promise((r) => setTimeout(r, 20));
    return codes.get(email) ?? "";
  };

  type Person = { email: string; ip: string; pk: InstanceType<typeof SoftPasskey>; device: string };
  const people: Person[] = [];
  for (let i = 0; i < USERS; i++) {
    const email = `person${i}@real.example`;
    const ip = `192.168.${i}.10`;
    const h = { "x-forwarded-for": ip };
    assert.equal((await post(agent, port, "/app/api/signup/start", { email }, h)).status, 200);
    const v = await post(agent, port, "/app/api/signup/verify", { email, code: await codeFor(email) }, h);
    assert.equal(v.status, 200, v.body);
    const { ticket } = JSON.parse(v.body) as { ticket: string };
    const pk = new SoftPasskey(ORIGIN, RP);
    const o = JSON.parse((await post(agent, port, "/app/api/signup/passkey/options", { ticket, orgName: `Shop ${i}` }, h)).body) as { flow: string; options: Record<string, unknown> };
    const f = await post(agent, port, "/app/api/signup/passkey/finish", { ticket, flow: o.flow, response: pk.create(o.options), name: "Laptop" }, h);
    assert.equal(f.status, 201, f.body);
    const device = ([] as string[]).concat(f.headers["set-cookie"] ?? []).find((c) => c.startsWith("__Host-recievr_device="))?.split(";")[0];
    assert.ok(device);
    people.push({ email, ip, pk, device });
  }

  /** One real sign-in, start to finish. */
  const signIn = async (p: Person) => {
    const t = performance.now();
    const h = { "x-forwarded-for": p.ip, cookie: p.device };
    const o = await post(agent, port, "/app/api/login/options", { email: p.email }, h);
    if (o.status !== 200) return { ms: performance.now() - t, ok: false, status: o.status };
    const { flow, options } = JSON.parse(o.body) as { flow: string; options: Record<string, unknown> };
    const mid = performance.now();
    const f = await post(agent, port, "/app/api/login/finish", { flow, response: p.pk.get(options) }, h);
    return { ms: performance.now() - t, ok: f.status === 200, status: f.status, at: t, options: mid - t };
  };
  /** Everyone signs in every 4 s, staggered, for `seconds`. */
  const people4s = async (seconds: number) => {
    const out: { ms: number; ok: boolean; status: number; at?: number; options?: number }[] = [];
    const end = Date.now() + seconds * 1000;
    await Promise.all(
      people.map(async (p, i) => {
        await new Promise((r) => setTimeout(r, (4000 / people.length) * i));
        while (Date.now() < end) {
          const next = Date.now() + 4000;
          out.push(await signIn(p));
          await new Promise((r) => setTimeout(r, Math.max(0, next - Date.now())));
        }
      }),
    );
    return out;
  };
  const pct = (xs: number[], q: number) => {
    const s = [...xs].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)] ?? NaN;
  };
  const summary = (name: string, r: { ms: number; ok: boolean; status: number }[]) => {
    const ms = r.map((x) => x.ms);
    const bad = r.filter((x) => !x.ok);
    console.log(`${name}: ${r.length} sign-ins, ${bad.length} failed${bad.length ? ` (${[...new Set(bad.map((b) => b.status))].join(", ")})` : ""}; p50 ${pct(ms, 0.5).toFixed(1)} ms, p95 ${pct(ms, 0.95).toFixed(1)} ms, p99 ${pct(ms, 0.99).toFixed(1)} ms, max ${Math.max(...ms).toFixed(1)} ms`);
    return { p95: pct(ms, 0.95), failed: bad.length, n: r.length };
  };

  console.log(`${USERS} people signed up (${process.env.LOAD_SERVERS ?? 1} server process(es); database: ${process.env.LOAD_DATABASE_URL ? "Postgres, its own process" : "in the server's process"}). Quiet first, 12 s.`);
  const quiet = summary("quiet", await people4s(12));

  console.log(`Flood: ${RATE} requests a second for ${SECONDS} s from ${ATTACKERS} attacker processes, a new address on every request.`);
  const stats: AttackStats[] = [];
  const attackers: ChildProcess[] = [];
  const finished = Promise.all(
    Array.from({ length: ATTACKERS }, () => {
      const a = fork(SELF, ["attack", String(port), String(RATE / ATTACKERS), String(SECONDS)], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
      attackers.push(a);
      return new Promise<void>((resolve) => {
        a.on("message", (m: Msg) => m.stats && stats.push(m.stats));
        a.on("exit", () => resolve());
      });
    }),
  );
  // People start a moment after the flood, and stop before it does.
  await new Promise((r) => setTimeout(r, 1000));
  srv.send("reset");
  const mine = monitorEventLoopDelay({ resolution: 10 });
  mine.enable();
  const floodRuns = await people4s(SECONDS - 3);
  const flood = summary("under flood", floodRuns);
  mine.disable();
  srv.send("lag");
  await finished;
  await new Promise((r) => setTimeout(r, 200));
  console.log(`event loop delay under flood: server ${serverLag}; the people's process ${lagText(mine)}`);
  if (process.env.LOAD_TRACE) {
    const t0 = Math.min(...floodRuns.map((r) => r.at ?? 0));
    for (const r of floodRuns) if (r.ms > 100) console.log(`  slow at ${(((r.at ?? 0) - t0) / 1000).toFixed(1)} s: ${r.ms.toFixed(0)} ms (options ${(r.options ?? 0).toFixed(0)} ms)`);
  }

  const t = stats.reduce<AttackStats>(
    (a, s) => ({ planned: a.planned + s.planned, sent: a.sent + s.sent, notSent: a.notSent + s.notSent, done: a.done + s.done, errors: a.errors + s.errors, status: Object.fromEntries([...new Set([...Object.keys(a.status), ...Object.keys(s.status)])].map((k) => [k, (a.status[k] ?? 0) + (s.status[k] ?? 0)])) }),
    { planned: 0, sent: 0, notSent: 0, done: 0, errors: 0, status: {} },
  );
  console.log(
    `flood: ${t.planned} planned, ${t.sent} sent (${(t.sent / SECONDS).toFixed(0)} a second), ${t.notSent} not sent, ${t.done} answered (${(t.done / SECONDS).toFixed(0)} a second), ${t.errors} connection errors; answers ${Object.entries(t.status)
      .map(([k, v]) => `${k}: ${v}`)
      .join(", ")}`,
  );

  const gone = new Promise((r) => srv.once("exit", r));
  srv.send("stop");
  await gone;
  agent.destroy();
  const sentRate = t.sent / SECONDS;
  assert.ok(sentRate >= RATE * 0.95, `the flood only reached ${sentRate.toFixed(0)} a second`);
  assert.equal(flood.failed, 0, "every real sign-in worked");
  assert.ok(flood.p95 < 300, `real sign-in p95 ${flood.p95.toFixed(1)} ms under flood`);
  console.log(`\nPASS: real sign-in p95 ${flood.p95.toFixed(1)} ms under ${sentRate.toFixed(0)} abusive requests a second (quiet: ${quiet.p95.toFixed(1)} ms)`);
}

if (mode === "server") void server();
else if (mode === "attack") void attacker();
else
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
