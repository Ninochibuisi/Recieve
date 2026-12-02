/**
 * The owner dashboard: a separate server on its own port, bound to this
 * machine by default (reach it through an SSH tunnel or a private network).
 *
 *   sign-in     password + authenticator code, cookie session
 *   reads       projects, payments, payouts, webhook deliveries, activity
 *   changes     every change needs the session plus a same-origin request
 *               with the dashboard's header (no cross-site forgery);
 *               changes to keys, money or where money goes also need a
 *               fresh authenticator code
 *
 * Secrets (API key, webhook secret, approval key) are shown once in the
 * response that creates them and are never readable again.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { CHAINS, SETTLEMENT_ASSETS, settlementUnlocksAt, type ChainId } from "@covanto/core";
import { EngineError, type CovantoEngine, type Merchant, type PayoutService, type Session } from "@covanto/engine";
import type { OwnerAuth, OwnerStore } from "./owner.js";

export type AdminDeps = {
  engine: CovantoEngine;
  payouts: PayoutService;
  auth: OwnerAuth;
  owner: OwnerStore;
  /** The address projects call (the public Covanto API), shown in setup instructions. */
  publicUrl?: string;
  /** Built dashboard (apps/covanto-admin/dist). */
  dist?: string;
  /** Cookies get Secure and the __Host- prefix (set when served over https). */
  secure: boolean;
  trustProxy?: boolean;
  /** Optional allowlist of client addresses. */
  allowIps?: string[];
  logger?: boolean;
};

const COOKIE = (secure: boolean) => (secure ? "__Host-covanto_owner" : "covanto_owner");

const STATUS: Record<string, number> = { UNAUTHORIZED: 401, NOT_FOUND: 404, INVALID_REQUEST: 400, RATE_LIMITED: 429, QUOTE_REFUSED: 409, SESSION_CLOSED: 409, BUSY: 409, FORBIDDEN: 403 };

const HEADERS: Record<string, string> = {
  "strict-transport-security": "max-age=63072000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
};

const PAGE_CSP = ["default-src 'self'", "script-src 'self'", "style-src 'self'", "font-src 'self'", "img-src 'self' data:", "connect-src 'self'", "base-uri 'none'", "form-action 'none'", "object-src 'none'", "frame-ancestors 'none'"].join("; ");

/* ---------- what the dashboard sees ---------- */

function projectView(m: Merchant) {
  return {
    id: m.id,
    name: m.name,
    domain: m.domain,
    webhookUrl: m.webhookUrl,
    allowedOrigins: m.allowedOrigins,
    keyId: m.apiKey.keyId,
    webhookSecrets: m.webhookSecrets.length,
    settlement: { chain: m.settlement.chain, chainName: CHAINS[m.settlement.chain].name, symbol: symbolOf(m.settlement.chain, m.settlement.token), address: m.settlement.address, usableFrom: settlementUnlocksAt(m.settlement).toISOString() },
    freshAddresses: !!m.settlementXpub,
    paused: !!m.pausedAt,
    createdAt: m.createdAt ?? null,
  };
}

const symbolOf = (chain: ChainId, token: string) => SETTLEMENT_ASSETS.find((a) => a.chain === chain && a.address.toLowerCase() === token.toLowerCase())?.symbol ?? "token";

function sessionView(s: Session) {
  return {
    id: s.id,
    reference: s.reference,
    amountCents: s.amountCents,
    state: s.state,
    createdAt: s.createdAt,
    paidWith: s.quote ? { chain: s.quote.token.chain, symbol: s.quote.token.symbol, mode: s.quote.mode } : null,
    txHash: (s as { payment?: { txHash?: string } }).payment?.txHash ?? null,
  };
}

const json = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));

/* ---------- server ---------- */

export function buildAdminServer(deps: AdminDeps): FastifyInstance {
  const app = Fastify({
    bodyLimit: 16_384,
    trustProxy: deps.trustProxy ?? false,
    logger: deps.logger ? { redact: ["req.headers.cookie", "res.headers['set-cookie']"] } : false,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
  });
  const cookieName = COOKIE(deps.secure);

  const tokenOf = (req: FastifyRequest): string | undefined => {
    for (const part of (req.headers.cookie ?? "").split(";")) {
      const [k, ...v] = part.trim().split("=");
      if (k === cookieName) return v.join("=");
    }
    return undefined;
  };
  const setCookie = (reply: FastifyReply, value: string, maxAge: number) =>
    reply.header("set-cookie", `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${deps.secure ? "; Secure" : ""}`);

  app.addHook("onRequest", async (req, reply) => {
    if (deps.allowIps?.length && !deps.allowIps.includes(req.ip)) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "not from here" } });
    if (!req.url.startsWith("/admin/api/")) return;
    // Changes must come from the dashboard itself: same origin, with its header.
    if (req.method !== "GET") {
      const origin = req.headers.origin;
      const host = req.headers.host;
      const sameOrigin = origin === undefined || origin === `${deps.secure ? "https" : "http"}://${host}`;
      if (req.headers["x-covanto-admin"] !== "1" || !sameOrigin) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "refused" } });
    }
    if (req.url === "/admin/api/login" || req.url === "/admin/api/me") return;
    if (!deps.auth.check(tokenOf(req))) return reply.code(401).send({ error: { code: "UNAUTHORIZED", message: "Sign in again." } });
  });

  app.addHook("onSend", async (req, reply, payload) => {
    for (const [k, v] of Object.entries(HEADERS)) if (!(k === "content-security-policy" && reply.getHeader(k)) && !(k === "cache-control" && reply.getHeader(k))) reply.header(k, v);
    return payload;
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof EngineError) return reply.code(STATUS[err.code] ?? 400).send({ error: { code: err.code, message: err.message } });
    const e = err as { validation?: unknown; statusCode?: number };
    if (e.validation || (e.statusCode && e.statusCode < 500)) return reply.code(400).send({ error: { code: "INVALID_REQUEST", message: "Check the form and try again." } });
    app.log.error(err);
    return reply.code(500).send({ error: { code: "INTERNAL", message: "Something went wrong." } });
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: { code: "NOT_FOUND", message: "not found" } }));

  const obj = (props: Record<string, unknown>, required: string[] = []) => ({ type: "object", additionalProperties: false, properties: props, required });
  const CODE = { type: "string", pattern: "^[0-9]{6}$" };
  const ID = { type: "string", pattern: "^[A-Za-z0-9_-]{6,64}$" };
  const idParams = { params: obj({ id: ID }, ["id"]) };

  /** Changes to keys, money or where money goes need a fresh code. */
  const stepUp = async (req: FastifyRequest) => {
    if (!(await deps.auth.stepUp((req.body as { code?: unknown } | undefined)?.code))) throw new EngineError("UNAUTHORIZED", "That code isn't right. Use the current code from your authenticator app.");
  };
  const audit = (req: FastifyRequest, action: string, project?: string, detail?: string) =>
    deps.owner.audit({ at: new Date().toISOString(), action, ip: req.ip, ...(project ? { project } : {}), ...(detail ? { detail } : {}) });

  /* ----- sign-in ----- */
  app.post("/admin/api/login", { schema: { body: obj({ password: { type: "string", maxLength: 200 }, code: { type: "string", maxLength: 6 } }, ["password", "code"]) } }, async (req, reply) => {
    const b = req.body as { password: string; code: string };
    const r = await deps.auth.signIn(req.ip, b.password, b.code);
    if ("refused" in r) {
      await audit(req, "sign-in refused");
      if (r.retryAfterMs) reply.header("retry-after", Math.ceil(r.retryAfterMs / 1000));
      return reply.code(r.retryAfterMs ? 429 : 401).send({ error: { code: "UNAUTHORIZED", message: r.refused } });
    }
    await audit(req, "signed in");
    setCookie(reply, r.token, 12 * 3600);
    return { ok: true };
  });
  app.post("/admin/api/logout", async (req, reply) => {
    deps.auth.signOut(tokenOf(req));
    setCookie(reply, "", 0);
    return { ok: true };
  });
  app.get("/admin/api/me", async (req) => ({ signedIn: deps.auth.check(tokenOf(req)) }));

  /* ----- overview ----- */
  app.get("/admin/api/overview", async () => {
    const now = Date.now();
    const projects = await deps.engine.merchants();
    let payments24h = 0;
    let settled7dCents = 0;
    let open = 0;
    const attention: { project: string; projectName: string; kind: string; id: string; note: string; at: string }[] = [];
    const daily = new Map<string, number>();
    for (let i = 13; i >= 0; i--) daily.set(new Date(now - i * 86_400_000).toISOString().slice(0, 10), 0);
    for (const m of projects) {
      for (const s of await deps.engine.recentSessions(m.id, 500)) {
        const age = now - s.createdAt.getTime();
        if (age < 86_400_000) payments24h++;
        const done = ["paid", "converting", "forwarding", "settled"].includes(s.state);
        if (done && age < 7 * 86_400_000) settled7dCents += s.amountCents;
        const day = s.createdAt.toISOString().slice(0, 10);
        if (done && daily.has(day)) daily.set(day, (daily.get(day) ?? 0) + s.amountCents);
        if (["awaiting_payment", "confirming", "converting", "forwarding"].includes(s.state)) open++;
        if (s.state === "held") attention.push({ project: m.id, projectName: m.name, kind: "payment", id: s.id, note: "Payment held for review: funds came from a flagged address", at: s.createdAt.toISOString() });
        if (s.state === "failed") attention.push({ project: m.id, projectName: m.name, kind: "payment", id: s.id, note: "Conversion or forwarding couldn't complete", at: s.createdAt.toISOString() });
      }
      const money = await deps.payouts.overviewFor(m.id);
      for (const p of money.payouts) if (p.status === "pending_approval") attention.push({ project: m.id, projectName: m.name, kind: "payout", id: p.id, note: `Payout of ${(p.amountCents / 100).toFixed(2)} waiting for approval`, at: p.createdAt.toISOString() });
      const failing = (await deps.engine.webhookDeliveries(m.id)).filter((o) => o.status === "dead" || (o.status === "pending" && o.attempts >= 3));
      if (failing.length) attention.push({ project: m.id, projectName: m.name, kind: "webhook", id: failing[0]!.id, note: `${failing.length} webhook ${failing.length === 1 ? "delivery is" : "deliveries are"} failing`, at: new Date((failing[0]!.event.created ?? 0) * 1000).toISOString() });
    }
    return { projects: projects.length, paused: projects.filter((m) => m.pausedAt).length, payments24h, settled7dCents, open, attention, daily: [...daily].map(([day, cents]) => ({ day, cents })) };
  });

  /* ----- projects ----- */
  app.get("/admin/api/options", async () => ({ publicUrl: deps.publicUrl ?? null, settlement: SETTLEMENT_ASSETS.map((a) => ({ chain: a.chain, chainName: CHAINS[a.chain].name, symbol: a.symbol })) }));

  app.get("/admin/api/projects", async () => {
    const all = await deps.engine.merchants();
    return Promise.all(
      all.map(async (m) => {
        const sessions = await deps.engine.recentSessions(m.id, 200);
        const lastAt = sessions[0]?.createdAt ?? null;
        return { ...projectView(m), payments30d: sessions.filter((s) => Date.now() - s.createdAt.getTime() < 30 * 86_400_000 && ["paid", "converting", "forwarding", "settled"].includes(s.state)).reduce((n, s) => n + s.amountCents, 0), lastPaymentAt: lastAt };
      }),
    );
  });

  app.post(
    "/admin/api/projects",
    {
      schema: {
        body: obj(
          {
            name: { type: "string", minLength: 1, maxLength: 80 },
            domain: { type: "string", minLength: 3, maxLength: 253, pattern: "^[a-z0-9.-]+$" },
            webhookUrl: { type: "string", maxLength: 2048 },
            allowedOrigins: { type: "array", minItems: 1, maxItems: 10, items: { type: "string", maxLength: 255 } },
            chain: { type: "string", enum: Object.keys(CHAINS) },
            symbol: { type: "string", enum: ["USDC", "USDT"] },
            address: { type: "string", maxLength: 100 },
            settlementXpub: { type: "string", maxLength: 120 },
            code: CODE,
          },
          ["name", "domain", "webhookUrl", "allowedOrigins", "chain", "symbol", "address", "code"],
        ),
      },
    },
    async (req, reply) => {
      await stepUp(req);
      const b = req.body as { name: string; domain: string; webhookUrl: string; allowedOrigins: string[]; chain: ChainId; symbol: string; address: string; settlementXpub?: string };
      const r = await deps.engine.registerMerchant({ name: b.name, domain: b.domain, webhookUrl: b.webhookUrl, allowedOrigins: b.allowedOrigins, settlement: { chain: b.chain, symbol: b.symbol, address: b.address }, ...(b.settlementXpub ? { settlementXpub: b.settlementXpub } : {}) });
      await audit(req, "project added", r.merchant.id, `${r.merchant.name}; settles ${b.symbol} on ${b.chain} to ${r.merchant.settlement.address}`);
      return reply.code(201).send({ project: projectView(r.merchant), apiKey: r.apiKey, webhookSecret: r.webhookSecret });
    },
  );

  app.get("/admin/api/projects/:id", { schema: idParams }, async (req) => {
    const id = (req.params as { id: string }).id;
    const m = await deps.engine.merchant(id);
    const [sessions, money, deliveries] = await Promise.all([deps.engine.recentSessions(id, 100), deps.payouts.overviewFor(id), deps.engine.webhookDeliveries(id)]);
    return json({
      project: projectView(m),
      sessions: sessions.map(sessionView),
      balances: money.balances,
      payouts: money.payouts.map((p) => ({ id: p.id, status: p.status, chain: p.chain, symbol: p.symbol, to: p.to, amountCents: p.amountCents, reference: p.reference, createdAt: p.createdAt, txHash: p.hashes[0] ?? null, failure: p.failure ?? null })),
      destinations: money.destinations,
      approvalKeySet: money.approvalKeySet,
      deliveries: deliveries.map((o) => ({ id: o.id, type: o.event.type, created: o.event.created, status: o.status, attempts: o.attempts, lastError: o.lastError ?? null })),
    });
  });

  app.post("/admin/api/projects/:id/update", { schema: { ...idParams, body: obj({ name: { type: "string", maxLength: 80 }, webhookUrl: { type: "string", maxLength: 2048 }, allowedOrigins: { type: "array", maxItems: 10, items: { type: "string", maxLength: 255 } }, code: CODE }, ["code"]) } }, async (req) => {
    await stepUp(req);
    const id = (req.params as { id: string }).id;
    const { code: _c, ...changes } = req.body as { name?: string; webhookUrl?: string; allowedOrigins?: string[]; code: string };
    const m = await deps.engine.updateMerchant(id, changes);
    await audit(req, "project updated", id, Object.keys(changes).join(", "));
    return projectView(m);
  });

  app.post("/admin/api/projects/:id/settlement", { schema: { ...idParams, body: obj({ address: { type: "string", maxLength: 100 }, code: CODE }, ["address", "code"]) } }, async (req) => {
    await stepUp(req);
    const id = (req.params as { id: string }).id;
    const m = await deps.engine.changeSettlement(id, (req.body as { address: string }).address);
    await audit(req, "settlement address changed", id, `${m.settlement.address}; used from ${settlementUnlocksAt(m.settlement).toISOString()}`);
    return projectView(m);
  });

  app.post("/admin/api/projects/:id/rotate-key", { schema: { ...idParams, body: obj({ code: CODE }, ["code"]) } }, async (req) => {
    await stepUp(req);
    const id = (req.params as { id: string }).id;
    const apiKey = await deps.engine.rotateApiKey(id);
    await audit(req, "API key replaced", id);
    return { apiKey };
  });

  app.post("/admin/api/projects/:id/rotate-webhook-secret", { schema: { ...idParams, body: obj({ code: CODE }, ["code"]) } }, async (req) => {
    await stepUp(req);
    const id = (req.params as { id: string }).id;
    const webhookSecret = await deps.engine.rotateWebhookSecret(id);
    await audit(req, "webhook secret replaced", id);
    return { webhookSecret };
  });

  app.post("/admin/api/projects/:id/approval-key", { schema: { ...idParams, body: obj({ code: CODE }, ["code"]) } }, async (req) => {
    await stepUp(req);
    const id = (req.params as { id: string }).id;
    await deps.engine.merchant(id);
    const approvalKey = await deps.payouts.issueApprovalKeyFor(id);
    await audit(req, "payout approval key issued", id);
    return { approvalKey };
  });

  app.post("/admin/api/projects/:id/pause", { schema: { ...idParams, body: obj({ paused: { type: "boolean" }, code: CODE }, ["paused", "code"]) } }, async (req) => {
    await stepUp(req);
    const id = (req.params as { id: string }).id;
    const paused = (req.body as { paused: boolean }).paused;
    const m = await deps.engine.setPaused(id, paused);
    await audit(req, paused ? "project paused" : "project resumed", id);
    return projectView(m);
  });

  app.post("/admin/api/projects/:id/webhooks/:event/redeliver", { schema: { params: obj({ id: ID, event: ID }, ["id", "event"]) } }, async (req) => {
    const { id, event } = req.params as { id: string; event: string };
    await deps.engine.redeliver(id, event);
    await audit(req, "webhook sent again", id, event);
    return { ok: true };
  });

  app.post("/admin/api/projects/:id/payouts/:payout/approve", { schema: { params: obj({ id: ID, payout: ID }, ["id", "payout"]), body: obj({ approvalKey: { type: "string", maxLength: 100 } }, ["approvalKey"]) } }, async (req) => {
    const { id, payout } = req.params as { id: string; payout: string };
    const p = await deps.payouts.approveFor(id, (req.body as { approvalKey: string }).approvalKey, payout);
    await audit(req, "payout approved", id, payout);
    return json({ id: p.id, status: p.status });
  });

  app.post("/admin/api/projects/:id/payouts/:payout/cancel", { schema: { params: obj({ id: ID, payout: ID }, ["id", "payout"]), body: obj({ code: CODE }, ["code"]) } }, async (req) => {
    await stepUp(req);
    const { id, payout } = req.params as { id: string; payout: string };
    const p = await deps.payouts.cancelFor(id, payout);
    await audit(req, "payout cancelled", id, payout);
    return json({ id: p.id, status: p.status });
  });

  app.get("/admin/api/activity", async () => deps.owner.recentAudit(200));

  /* ----- the dashboard page ----- */
  if (deps.dist) {
    const dist = deps.dist;
    const page = async (_req: FastifyRequest, reply: FastifyReply) => {
      const html = await readFile(join(dist, "index.html"), "utf8").catch(() => null);
      if (!html) return reply.code(503).type("text/plain").send("dashboard not built: pnpm --filter @covanto/admin build");
      return reply.header("content-security-policy", PAGE_CSP).type("text/html; charset=utf-8").send(html);
    };
    app.get("/", async (_req, reply) => reply.redirect("/admin/"));
    app.get("/admin", async (_req, reply) => reply.redirect("/admin/"));
    app.get("/admin/", page);
    app.get("/admin/assets/:file", async (req, reply) => {
      const file = (req.params as { file: string }).file;
      if (!/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*\.(js|css|woff2|svg)$/.test(file)) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "not found" } });
      const body = await readFile(join(dist, "assets", file)).catch(() => null);
      if (!body) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "not found" } });
      const type = { js: "text/javascript", css: "text/css", woff2: "font/woff2", svg: "image/svg+xml" }[file.split(".").pop() as string] as string;
      return reply.header("cache-control", "private, max-age=31536000, immutable").type(type).send(body);
    });
  }

  return app;
}
