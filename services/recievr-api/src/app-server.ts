/**
 * The merchant dashboard's server (app.recievr.com): sign-up, sign-in,
 * recovery, organisations and members, and the projects an organisation owns.
 *
 *   sign-up     email, password, then the emailed code; a passkey can follow
 *   sign-in     email and password, then the passkey (or an emailed code or
 *               link without it, or an authenticator code if added); or the
 *               passkey alone; cookie session (__Host-, HttpOnly, Secure, Strict)
 *   changes     every change needs the session plus a same-origin request with
 *               the dashboard's header; keys, money, addresses and members also
 *               need the right role and a fresh passkey touch, and are locked
 *               while a recovery is under way
 *
 * It runs beside the sandbox: projects made here are test projects with test
 * keys. Projects outside the person's organisation answer "not found".
 */
import { sendBuilt } from "./built-files.js";
import { IMAGE_LIMITS, type ShopProfile } from "@recievr/engine";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHmac, timingSafeEqual } from "node:crypto";
import { safeRequestLog } from "./log-safe.js";
import { CardError } from "@recievr/cards";
import type { CardService } from "./cards.js";
import type { HoldDesk } from "@recievr/hold";
import { holdProblem } from "./hold.js";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { API_SCOPES, BoundedMap, CHAINS, SAME_COIN_CHAINS, SETTLEMENT_ASSETS, settlementUnlocksAt, TX_EXPLORERS, findVerified, isCheckoutChain, take, type ApiScope, type Bucket, type ChainId } from "@recievr/core";
import { alertsOf, type AlertPrefs } from "./merchant-alerts.js";
import { EngineError, isWaiting, SUBSCRIBABLE_EVENTS, payoutAssetOn, USE_CASES, refundableCents, refundedCents, refundToken, type Refund, type Session, type Merchant, type PaymentLink, type LinkItem, type PayoutService, type RecievrEngine, type UseCase } from "@recievr/engine";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { LIMITS, ROLES, VOLUMES, isNo, levelLimits, nobodyThere, type Accounts, type Action, type No, type Review } from "./accounts.js";
import { SHIELD, type Shield, type ShieldVerdict } from "./shield.js";

export type AppDeps = {
  /** The sandbox engine: accounts open in test mode, so every project here is a test project. */
  engine: RecievrEngine;
  payouts: PayoutService;
  accounts: Accounts;
  /** Built dashboard (apps/recievr-app/dist). */
  dist?: string;
  /** The public Recievr API, shown in setup snippets. */
  publicUrl: string;
  trustProxy?: boolean;
  logger?: boolean;
  /** The abuse shield in front of sign-up, sign-in and recovery. The server always has one. */
  shield?: Shield;
  /** The other dashboard (the live one from test, the test one from live), for the switch at the top. */
  otherDashboard?: string;
  /**
   * The one-way link between the dashboards. On live: where the test server is
   * (inside the private network) and the shared secret, so one live account can
   * open test mode. On test: the same secret, to accept those requests.
   */
  testLink?: { url?: string; secret: string };
  /** Card payments, when this server takes them. */
  cards?: CardService;
  /** Protected payments, when this server has them. */
  hold?: Pick<HoldDesk, "view" | "sent" | "say">;
};

/** What a business sees of its own review. Who decided stays with Recievr. */
const reviewView = (r: Review | undefined) =>
  r ? { status: r.status, business: r.business, submittedAt: r.submittedAt, decidedAt: r.decidedAt, note: r.status === "declined" ? r.note : null } : null;

/** Routes anyone can call without an account: where floods, stuffing and guessing land. */
const GUARDED = new Set(["/app/api/signup/start", "/app/api/signup/verify", "/app/api/login/options", "/app/api/login/finish", "/app/api/recover/code", "/app/api/recover/start", "/app/api/signup/password", "/app/api/signin/password", "/app/api/signin/passkey", "/app/api/signin/email-instead", "/app/api/signin/code", "/app/api/signin/link", "/app/api/reset/code", "/app/api/reset"]);
/** Where a sign-in finishes: the shield forgives this network its failures. */
const SIGNED_IN_AT = new Set(["/app/api/login/finish", "/app/api/signin/code", "/app/api/signin/link", "/app/api/signin/passkey"]);
/** Where a browser becomes known: a sign-in or sign-up just worked. */
const KNOWN_AFTER = new Set(["/app/api/login/finish", "/app/api/signup/passkey/finish", "/app/api/signup/password", "/app/api/signin/code", "/app/api/signin/link", "/app/api/signin/passkey"]);

const PAGE_CSP = ["default-src 'self'", "script-src 'self'", "style-src 'self'", "font-src 'self'", "img-src 'self' data:", "connect-src 'self'", "base-uri 'none'", "form-action 'self'", "object-src 'none'", "frame-ancestors 'none'"].join("; ");
/** The dashboard's own pages; everything else under / is not found. */
const PAGES = ["/", "/signup", "/signin", "/reset", "/recover", "/recover/cancel", "/invite"];

/** A request from the live dashboard to the test server, on behalf of someone signed in on live. */
export type LinkRequest = { at: number; email: string; live: string; orgName: string; method: "GET" | "POST"; path: string; body?: unknown };
/** Signature for a live-to-test request: HMAC-SHA256 over every field, in order. */
export const linkSignature = (secret: string, m: LinkRequest) =>
  createHmac("sha256", secret).update(`recievr link v2\n${m.at}\n${m.email}\n${m.live}\n${m.orgName}\n${m.method}\n${m.path}\n${JSON.stringify(m.body ?? null)}`).digest("hex");
/** What test mode reaches: who you are there, the options, and an organisation's projects. Never team, security or business details. */
const TEST_PATHS = /^(me|options|orgs\/org_[a-f0-9]{18}\/pulse|orgs\/org_[a-f0-9]{18}\/projects(\/[A-Za-z0-9_-]{1,64}(\/[a-z-]{1,30}(\/([a-z-]{1,30}|plinkt_[A-Za-z0-9_-]{6,64}\/(active|stop-reminders|next-part|page)|sess_[A-Za-z0-9_-]{6,64}(\/proof)?|inct_[A-Za-z0-9_-]{6,64}\/off|imgt_[A-Za-z0-9_-]{6,64}))?)?)?)$/;
/** A picture sent as text is about a third larger, plus the words around it. */
const PICTURE_BODY = 420_000;

const HEADERS: Record<string, string> = {
  "strict-transport-security": "max-age=63072000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  // No business, payment link or checkout is ever listed by a search engine.
  "x-robots-tag": "noindex, nofollow, noarchive",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
};

const STATUS: Record<string, number> = { UNAUTHORIZED: 401, FORBIDDEN: 403, NOT_FOUND: 404, INVALID_REQUEST: 400, RATE_LIMITED: 429, IDEMPOTENCY_CONFLICT: 409, BUSY: 409, QUOTE_REFUSED: 409, SESSION_CLOSED: 409 };

/** A protected payment is never shown as the business's own until the contract has paid them. */
const shownState = (s: Session) => (isWaiting(s) ? { held: "protected_send", sent: "protected_sent", disputed: "disputed" }[s.hold?.facts?.stage as "held" | "sent" | "disputed"] : s.state);

const symbolOf = (chain: ChainId, token: string) => SETTLEMENT_ASSETS.find((a) => a.chain === chain && a.address.toLowerCase() === token.toLowerCase())?.symbol ?? "token";

function viewOf(m: Merchant, payoutNetworks: readonly ChainId[]) {
  return {
    id: m.id,
    name: m.name,
    domain: m.domain,
    webhookUrl: m.webhookUrl,
    allowedOrigins: m.allowedOrigins,
    keyId: m.apiKey.keyId,
    restrictedKeys: (m.restrictedKeys ?? []).map((k) => ({ keyId: k.keyId, label: k.label, scopes: k.scopes, revoked: !!k.revokedAt })),
    settlement: { chain: m.settlement.chain, chainName: CHAINS[m.settlement.chain].name, symbol: symbolOf(m.settlement.chain, m.settlement.token), address: m.settlement.address },
    // Networks paid out in their own coin: the address, and when it can first be paid (24 hours after it is set).
    coinPayouts: Object.fromEntries(SAME_COIN_CHAINS.map((c) => {
      const a = m.coinPayouts?.[c];
      return [c, a ? { address: a.address, usableFrom: settlementUnlocksAt(a).toISOString() } : null];
    })),
    // Every other EVM network payments can be received on: the payout address there, or null when it isn't offered.
    networkPayouts: payoutNetworks.filter((c) => c !== m.settlement.chain).flatMap((c) => {
      const coin = payoutAssetOn(c, symbolOf(m.settlement.chain, m.settlement.token));
      const a = m.networkPayouts?.[c];
      return coin ? [{ chain: c, chainName: CHAINS[c].name, symbol: coin.symbol, address: a?.address ?? null, usableFrom: a ? settlementUnlocksAt(a).toISOString() : null }] : [];
    }),
    paused: !!m.pausedAt,
    useCase: m.useCase ?? null,
    webhookCheckedAt: m.webhookCheckedAt ?? null,
    webhookEvents: m.webhookEvents ?? null,
    webhookSecretChangedAt: m.webhookSecretChangedAt ?? null,
    createdAt: m.createdAt ?? null,
    settings: { networks: m.settings?.networks ?? null, checkoutMinutes: m.settings?.checkoutMinutes ?? null, color: m.settings?.color ?? null, customerPaysFee: !!m.settings?.customerPaysFee, protect: m.settings?.protect ?? null },
    profile: m.profile ?? {},
  };
}

/** What went wrong with a test send, in words a developer can act on. */
function testProblem(status: number, error: string | null): string {
  if (error?.startsWith("url refused")) return "That webhook address can't be used. It must be a public https address.";
  if (error?.startsWith("host resolves")) return "That address doesn't lead to a public server we can reach.";
  if (status === 0) return "Your server didn't answer in time, or refused the connection.";
  if (status === 401 || status === 403) return "Your server turned the event away. Check that it checks the signature with this project's webhook signing secret.";
  if (status === 404) return "Your server says that page doesn't exist. Check the path of the webhook address.";
  return "Your server answered, but not with success. It should answer with success once it has checked the signature.";
}

/** Test sends to a project's own webhook: a few in a row, then one every 12 seconds, so the button can't be used to hammer a server. */
const TEST_SEND = { burst: 5, perSecond: 1 / 12 };

const json = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));

/** a****@example.com */
const maskEmail = (e: string) => {
  const [u = "", d = ""] = e.split("@");
  return `${u.slice(0, 1)}${"*".repeat(Math.max(1, Math.min(6, u.length - 1)))}@${d}`;
};

class Refusal extends Error {
  constructor(readonly no: No) {
    super(no.refused);
  }
}
/** Unwraps a result, or answers with its refusal. */
function ok<T>(r: T | No): T {
  if (isNo(r)) throw new Refusal(r);
  return r;
}

export function buildAppServer(deps: AppDeps): FastifyInstance {
  const projectView = (m: Merchant) => ({ ...viewOf(m, deps.engine.payoutNetworks()), canProtect: !!deps.hold });
  const app = Fastify({
    bodyLimit: 16_384,
    trustProxy: deps.trustProxy ?? false,
    logger: deps.logger ? { ...safeRequestLog, redact: ["req.headers.cookie", "res.headers['set-cookie']"] } : false,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
  });
  const A = deps.accounts;
  const origin = A.rp.origin;
  const secure = origin.startsWith("https://");
  const cookieName = secure ? "__Host-recievr_app" : "recievr_app";

  const tokenOf = (req: FastifyRequest): string | undefined => {
    for (const part of (req.headers.cookie ?? "").split(";")) {
      const [k, ...v] = part.trim().split("=");
      if (k === cookieName) return v.join("=");
    }
    return undefined;
  };
  const setCookie = (reply: FastifyReply, value: string, maxAge: number) =>
    reply.header("set-cookie", `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? "; Secure" : ""}`);
  const signedIn = (reply: FastifyReply, token: string) => setCookie(reply, token, LIMITS.maxMs / 1000);
  const deviceCookie = secure ? "__Host-recievr_device" : "recievr_device";
  const cookieOf = (req: FastifyRequest, name: string): string | undefined => {
    for (const part of (req.headers.cookie ?? "").split(";")) {
      const [k, ...v] = part.trim().split("=");
      if (k === name) return v.join("=");
    }
    return undefined;
  };
  const shield = deps.shield;
  const pathOf = (req: FastifyRequest) => req.url.split("?")[0] as string;
  /** Work each request has proved, from the shield's first look to its second. */
  const proven = new WeakMap<FastifyRequest, number>();
  const turnAway = (reply: FastifyReply, v: Exclude<ShieldVerdict, { ok: true }>) => {
    if (v.retryAfterMs) reply.header("retry-after", Math.ceil(v.retryAfterMs / 1000));
    return reply.code(v.status).send({ error: { code: v.code, message: v.message, ...(v.challenge ? { challenge: v.challenge, bits: v.bits } : {}) } });
  };

  app.addHook("onRequest", (req, _reply, next) => (req.headers["x-recievr-away"] === undefined ? next() : nobodyThere.run(true, next)));
  app.addHook("onRequest", async (req, reply) => {
    if (!req.url.startsWith("/app/api/")) return;
    // Changes must come from the dashboard itself: its exact origin, with its header.
    if (req.method !== "GET" && (req.headers["x-recievr-app"] !== "1" || req.headers.origin !== origin)) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "refused" } });
    // The shield decides before the body is even read: the network's budget,
    // then any work it owes. A flood is turned away for almost nothing.
    if (shield && req.method === "POST" && GUARDED.has(pathOf(req))) {
      const v = shield.admit(req.ip);
      if (!v.ok) return turnAway(reply, v);
      const work = req.headers["x-recievr-work"];
      const g = shield.gate(req.ip, { knownDevice: shield.knownDevice(cookieOf(req, deviceCookie)), ...(typeof work === "string" ? { work } : {}) });
      if (!g.ok) return turnAway(reply, g);
      proven.set(req, g.proven ?? 0);
    }
  });
  if (shield) {
    app.addHook("preHandler", async (req, reply) => {
      if (req.method !== "POST" || !GUARDED.has(pathOf(req))) return;
      // Then, with the body read, the address it's about counts towards the
      // network's distinct emails, which may raise what it owes.
      const email = (req.body as { email?: unknown } | undefined)?.email;
      if (typeof email !== "string") return;
      shield.note(req.ip, email);
      const v = shield.gate(req.ip, { knownDevice: shield.knownDevice(cookieOf(req, deviceCookie)), have: proven.get(req) ?? 0 });
      if (!v.ok) return turnAway(reply, v);
    });
    app.addHook("onSend", async (req, reply, payload) => {
      const path = pathOf(req);
      if (req.method !== "POST") return payload;
      if (GUARDED.has(path) && (reply.statusCode === 401 || reply.statusCode === 403)) shield.failed(req.ip, cookieOf(req, deviceCookie));
      if (KNOWN_AFTER.has(path) && reply.statusCode < 300) {
        if (SIGNED_IN_AT.has(path)) shield.succeeded(req.ip);
        const cur = reply.getHeader("set-cookie");
        const mark = `${deviceCookie}=${shield.deviceMark()}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(SHIELD.deviceMs / 1000)}${secure ? "; Secure" : ""}`;
        reply.header("set-cookie", [...(Array.isArray(cur) ? cur : cur !== undefined ? [String(cur)] : []), mark]);
      }
      return payload;
    });
  }
  app.addHook("onSend", async (_req, reply, payload) => {
    for (const [k, v] of Object.entries(HEADERS)) if (!reply.getHeader(k)) reply.header(k, v);
    return payload;
  });
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof Refusal) {
      if (err.no.retryAfterMs) reply.header("retry-after", Math.ceil(err.no.retryAfterMs / 1000));
      return reply.code(err.no.status).send({ error: { code: err.no.code, message: err.no.refused } });
    }
    const held = holdProblem(err);
    if (held) return reply.code(held.status).send(held.body);
    if (err instanceof CardError) return reply.code(err.code === "TRY_AGAIN" ? 503 : 400).send({ error: { code: err.code, message: err.message } });
    if (err instanceof EngineError) return reply.code(STATUS[err.code] ?? 400).send({ error: { code: err.code, message: err.message } });
    const e = err as { validation?: unknown; statusCode?: number };
    if (e.validation || (e.statusCode && e.statusCode < 500)) return reply.code(400).send({ error: { code: "INVALID_REQUEST", message: "Check the form and try again." } });
    app.log.error(err);
    return reply.code(500).send({ error: { code: "INTERNAL", message: "Something went wrong." } });
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: { code: "NOT_FOUND", message: "not found" } }));

  const obj = (props: Record<string, unknown>, required: string[] = []) => ({ type: "object", additionalProperties: false, properties: props, required });
  const EMAIL = { type: "string", minLength: 3, maxLength: 254 };
  const TOKEN = { type: "string", minLength: 16, maxLength: 64 };
  const PROOF = { type: "string", minLength: 16, maxLength: 64 };
  const CRED = { type: "object", maxProperties: 12 }; // checked in full by the passkey verifier
  const NAME = { type: "string", maxLength: 40 };
  const ID = { type: "string", pattern: "^[A-Za-z0-9_-]{6,64}$" };
  const orgParams = { params: obj({ org: ID }, ["org"]) };
  const projParams = { params: obj({ org: ID, id: ID }, ["org", "id"]) };

  /** The gate: session, membership, role; sensitive actions also need the proof and no recovery under way. */
  const allow = async (req: FastifyRequest, action: Action) => {
    const org = (req.params as { org: string }).org;
    return ok(await A.authorize(tokenOf(req), org, action, (req.body as { proof?: unknown } | undefined)?.proof));
  };
  /** A project this organisation owns, or "not found" (the same answer as a project that doesn't exist). */
  const project = async (req: FastifyRequest, action: Action) => {
    const g = await allow(req, action);
    const id = (req.params as { id: string }).id;
    if (!g.org.projects.includes(id)) throw new Refusal({ refused: "not found", status: 404, code: "NOT_FOUND" });
    return { ...g, merchant: await deps.engine.merchant(id) };
  };
  const audit = (req: FastifyRequest, by: string, org: string, action: string, detail?: string) => A.store.audit({ at: new Date().toISOString(), action, by, org, ip: req.ip, ...(detail ? { detail } : {}) });

  /* ----- sign-up ----- */

  app.post("/app/api/signup/start", { schema: { body: obj({ email: EMAIL }, ["email"]) } }, async (req) => ok(await A.signupStart(req.ip, (req.body as { email: string }).email)));

  app.post("/app/api/signup/verify", { schema: { body: obj({ email: EMAIL, code: { type: "string", maxLength: 12 } }, ["email", "code"]) } }, async (req) => {
    const b = req.body as { email: string; code: string };
    return ok(await A.signupVerify(req.ip, b.email, b.code.replace(/\s/g, "")));
  });

  app.post("/app/api/signup/passkey/options", { schema: { body: obj({ ticket: TOKEN, orgName: { type: "string", maxLength: 120 } }, ["ticket"]) } }, async (req) => {
    const b = req.body as { ticket: string; orgName?: string };
    return ok(await A.signupPasskeyOptions(b.ticket, b.orgName));
  });

  app.post("/app/api/signup/passkey/finish", { schema: { body: obj({ ticket: TOKEN, flow: { type: "string", maxLength: 40 }, response: CRED, name: NAME }, ["ticket", "flow", "response"]) } }, async (req, reply) => {
    const b = req.body as { ticket: string; flow: string; response: RegistrationResponseJSON; name?: string };
    const r = ok(await A.signupFinish(req.ip, b.ticket, b.flow, b.response, b.name));
    signedIn(reply, r.token);
    // Shown once. The dashboard then asks for a second passkey on another device.
    return reply.code(201).send({ email: r.account.email, org: { id: r.org.id, name: r.org.name, mode: r.org.mode }, recoveryCodes: r.recoveryCodes, passkeys: 1, addSecondPasskey: true });
  });

  app.post("/app/api/signup/password", { schema: { body: obj({ ticket: TOKEN, password: { type: "string", maxLength: 200 }, orgName: { type: "string", maxLength: 120 } }, ["ticket", "password"]) } }, async (req, reply) => {
    const b = req.body as { ticket: string; password: string; orgName?: string };
    const r = ok(await A.signupWithout(req.ip, b.ticket, b.password, b.orgName));
    signedIn(reply, r.token);
    return reply.code(201).send({ email: r.account.email, org: { id: r.org.id, name: r.org.name, mode: r.org.mode }, recoveryCodes: r.recoveryCodes, passkeys: 0, addSecondPasskey: false });
  });

  /* ----- test mode inside the live dashboard (one way: live to test) ----- */

  const link = deps.testLink;
  if (link && !link.url) {
    // The test side: requests signed with the shared secret, within a minute, for project routes only.
    app.post("/internal/link/proxy", { bodyLimit: PICTURE_BODY + 4096, schema: { body: obj({ at: { type: "integer" }, email: EMAIL, live: { type: "string", maxLength: 40 }, orgName: { type: "string", maxLength: 120 }, method: { type: "string", enum: ["GET", "POST"] }, path: { type: "string", maxLength: 300 }, body: {} }, ["at", "email", "live", "orgName", "method", "path"]) } }, async (req, reply) => {
      const b = req.body as LinkRequest;
      const sig = String(req.headers["x-recievr-link"] ?? "");
      const want = linkSignature(link.secret, b);
      const okSig = sig.length === want.length && timingSafeEqual(Buffer.from(sig), Buffer.from(want));
      if (!okSig || Math.abs(Date.now() - b.at) > 60_000 || !TEST_PATHS.test(b.path)) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "refused" } });
      const s = ok(await A.linkedSession(b.email, b.live, b.orgName));
      try {
        const r = await app.inject({ method: b.method, url: `/app/api/${b.path}`, headers: { cookie: `${cookieName}=${s.token}`, origin, "x-recievr-app": "1" }, ...(b.method === "POST" ? { payload: (b.body ?? {}) as object } : {}) });
        return reply.code(r.statusCode).header("content-type", "application/json").send(r.body);
      } finally {
        await A.endSession(s.token);
      }
    });
  }
  if (link?.url) {
    // The live side: the signed-in person's test projects, through the private link.
    const forward = async (req: FastifyRequest, reply: FastifyReply) => {
      const path = (req.params as { "*": string })["*"] ?? "";
      if (!TEST_PATHS.test(path)) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "not found" } });
      const r = ok(await A.me(tokenOf(req)));
      if (r.session.kind !== "full") throw new Refusal({ refused: "Sign in again.", status: 401, code: "UNAUTHORIZED" });
      const msg: LinkRequest = { at: Date.now(), email: r.account.email, live: r.account.id, orgName: r.orgs[0]?.org.name ?? "My business", method: req.method === "POST" ? "POST" : "GET", path, ...(req.method === "POST" ? { body: req.body ?? {} } : {}) };
      const res = await fetch(`${link.url}/internal/link/proxy`, { method: "POST", headers: { "content-type": "application/json", "x-recievr-link": linkSignature(link.secret, msg) }, body: JSON.stringify(msg), signal: AbortSignal.timeout(10_000) }).catch(() => null);
      if (!res) throw new Refusal({ refused: "Test mode isn't reachable right now. Try again in a minute.", status: 503, code: "UNAVAILABLE" });
      return reply.code(res.status).header("content-type", "application/json").send(await res.text());
    };
    app.get("/app/api/test/*", forward);
    app.post("/app/api/test/*", { bodyLimit: PICTURE_BODY }, forward);
  }

  /* ----- sign-in ----- */

  /** A sign-in step either asks for the next code or, when done, sets the session. */
  const signInReply = (reply: FastifyReply, r: Awaited<ReturnType<Accounts["signInCode"]>>) => {
    const x = ok(r);
    signedIn(reply, x.token);
    return { done: true, email: x.account.email };
  };
  const CODE = { type: "string", maxLength: 40 };
  app.post("/app/api/signin/password", { schema: { body: obj({ email: EMAIL, password: { type: "string", maxLength: 200 } }, ["email", "password"]) } }, async (req) => {
    const b = req.body as { email: string; password: string };
    return ok(await A.signInPassword(req.ip, b.email, b.password));
  });
  app.post("/app/api/signin/passkey", { schema: { body: obj({ flow: { type: "string", maxLength: 40 }, response: CRED }, ["flow", "response"]) } }, async (req, reply) => {
    const b = req.body as { flow: string; response: AuthenticationResponseJSON };
    return signInReply(reply, await A.signInPasskey(req.ip, b.flow, b.response));
  });
  app.post("/app/api/signin/email-instead", { schema: { body: obj({ flow: { type: "string", maxLength: 40 } }, ["flow"]) } }, async (req) => ok(await A.signInEmailInstead(req.ip, (req.body as { flow: string }).flow)));
  app.post("/app/api/signin/code", { schema: { body: obj({ flow: { type: "string", maxLength: 40 }, code: CODE }, ["flow", "code"]) } }, async (req, reply) => {
    const b = req.body as { flow: string; code: string };
    return signInReply(reply, await A.signInCode(req.ip, b.flow, b.code));
  });
  app.post("/app/api/signin/link", { schema: { body: obj({ link: TOKEN }, ["link"]) } }, async (req, reply) => signInReply(reply, await A.signInLink(req.ip, (req.body as { link: string }).link)));
  app.post("/app/api/reset/code", { schema: { body: obj({ email: EMAIL }, ["email"]) } }, async (req) => ok(await A.resetCode(req.ip, (req.body as { email: string }).email)));
  app.post("/app/api/reset", { schema: { body: obj({ email: EMAIL, code: CODE, password: { type: "string", maxLength: 200 }, authCode: CODE }, ["email", "code", "password"]) } }, async (req) => {
    const b = req.body as { email: string; code: string; password: string; authCode?: string };
    return ok(await A.resetPassword(req.ip, b.email, b.code.replace(/\s/g, ""), b.password, b.authCode));
  });

  app.post("/app/api/login/options", { schema: { body: obj({ email: EMAIL }, ["email"]) } }, async (req) => ok(await A.loginOptions(req.ip, (req.body as { email: string }).email)));

  app.post("/app/api/login/finish", { schema: { body: obj({ flow: { type: "string", maxLength: 40 }, response: CRED }, ["flow", "response"]) } }, async (req, reply) => {
    const b = req.body as { flow: string; response: AuthenticationResponseJSON };
    const r = ok(await A.loginFinish(req.ip, b.flow, b.response));
    signedIn(reply, r.token);
    return { email: r.account.email, passkeys: r.account.passkeys.length, addSecondPasskey: r.account.passkeys.length < 2 };
  });

  app.post("/app/api/logout", async (req, reply) => {
    await A.signOut(tokenOf(req));
    setCookie(reply, "", 0);
    return { ok: true };
  });

  app.post("/app/api/logout-everywhere", async (req, reply) => {
    ok(await A.signOutEverywhere(tokenOf(req)));
    setCookie(reply, "", 0);
    return { ok: true };
  });

  app.get("/app/api/me", async (req) => {
    const r = ok(await A.me(tokenOf(req)));
    const a = r.account;
    return {
      email: a.email,
      session: r.session.kind,
      passkeys: a.passkeys.map((p) => ({ id: p.id, name: p.name, createdAt: p.createdAt, lastUsedAt: p.lastUsedAt, backedUp: p.backedUp })),
      addSecondPasskey: a.passkeys.length < 2,
      recoveryCodesLeft: a.recoveryCodes.length,
      recoveryContact: a.recoveryContact ? maskEmail(a.recoveryContact) : null,
      recovery: a.recovery ? { readyAt: a.recovery.readyAt, startedAt: a.recovery.startedAt } : null,
      password: !!a.password,
      authenticator: !!a.totp,
      holdUntil: a.holdUntil && Date.parse(a.holdUntil) > Date.now() ? a.holdUntil : null,
      orgs: r.session.kind === "full" ? r.orgs.map((o) => ({ id: o.org.id, name: o.org.name, mode: o.org.mode ?? "test", role: o.role, review: o.org.review?.status ?? null })) : [],
    };
  });

  /* ----- a fresh passkey touch ----- */

  app.post("/app/api/step-up/options", async (req) => ok(await A.stepUpOptions(tokenOf(req))));
  app.post("/app/api/step-up/finish", { schema: { body: obj({ flow: { type: "string", maxLength: 40 }, response: CRED }, ["flow", "response"]) } }, async (req) => {
    const b = req.body as { flow: string; response: AuthenticationResponseJSON };
    return ok(await A.stepUpFinish(tokenOf(req), b.flow, b.response));
  });

  app.post("/app/api/step-up/email", async (req) => ok(await A.stepUpEmail(tokenOf(req))));
  app.post("/app/api/step-up/code", { schema: { body: obj({ method: { type: "string", enum: ["authenticator", "email"] }, code: { type: "string", maxLength: 12 } }, ["method", "code"]) } }, async (req) => {
    const b = req.body as { method: string; code: string };
    return ok(await A.stepUpCode(tokenOf(req), b.method, b.code));
  });

  /* ----- security ----- */

  app.post("/app/api/security/password", { schema: { body: obj({ password: { anyOf: [{ type: "string", maxLength: 200 }, { type: "null" }] }, proof: PROOF }, ["password", "proof"]) } }, async (req) => {
    const b = req.body as { password: string | null; proof: string };
    return ok(await A.setPassword(req.ip, tokenOf(req), b.proof, b.password));
  });
  app.post("/app/api/security/authenticator/start", { schema: { body: obj({ proof: PROOF }, ["proof"]) } }, async (req) => ok(await A.totpStart(tokenOf(req), (req.body as { proof: string }).proof)));
  app.post("/app/api/security/authenticator/finish", { schema: { body: obj({ code: { type: "string", maxLength: 12 } }, ["code"]) } }, async (req) => ok(await A.totpFinish(req.ip, tokenOf(req), (req.body as { code: string }).code)));
  app.post("/app/api/security/authenticator/remove", { schema: { body: obj({ proof: PROOF }, ["proof"]) } }, async (req) => ok(await A.totpRemove(req.ip, tokenOf(req), (req.body as { proof: string }).proof)));

  app.post("/app/api/security/passkeys/options", { schema: { body: obj({ proof: PROOF }) } }, async (req) => ok(await A.addPasskeyOptions(tokenOf(req), (req.body as { proof?: string } | undefined)?.proof)));

  app.post("/app/api/security/passkeys/finish", { schema: { body: obj({ flow: { type: "string", maxLength: 40 }, response: CRED, name: NAME }, ["flow", "response"]) } }, async (req, reply) => {
    const b = req.body as { flow: string; response: RegistrationResponseJSON; name?: string };
    const r = ok(await A.addPasskeyFinish(req.ip, tokenOf(req), b.flow, b.response, b.name));
    if (r.endedRecovery) setCookie(reply, "", 0); // sign in properly with the new passkey
    return { passkey: { id: r.passkey.id, name: r.passkey.name }, signInAgain: r.endedRecovery };
  });

  app.post("/app/api/security/passkeys/remove", { schema: { body: obj({ id: { type: "string", maxLength: 1400 }, proof: PROOF }, ["id", "proof"]) } }, async (req) => {
    const b = req.body as { id: string; proof: string };
    return ok(await A.removePasskey(tokenOf(req), b.proof, b.id));
  });

  app.post("/app/api/security/recovery-codes", { schema: { body: obj({ proof: PROOF }, ["proof"]) } }, async (req) => ok(await A.newRecoveryCodes(tokenOf(req), (req.body as { proof: string }).proof)));

  app.post("/app/api/security/recovery-contact", { schema: { body: obj({ email: { anyOf: [EMAIL, { type: "null" }] }, proof: PROOF }, ["email", "proof"]) } }, async (req) => {
    const b = req.body as { email: string | null; proof: string };
    return ok(await A.setRecoveryContact(tokenOf(req), b.proof, b.email));
  });

  app.post("/app/api/security/recovery/cancel", async (req) => ok(await A.cancelRecovery(req.ip, tokenOf(req))));

  /* ----- recovery: lost every passkey ----- */

  app.post("/app/api/recover/code", { schema: { body: obj({ email: EMAIL }, ["email"]) } }, async (req) => ok(await A.recoverCode(req.ip, (req.body as { email: string }).email)));

  app.post("/app/api/recover/start", { schema: { body: obj({ email: EMAIL, code: { type: "string", maxLength: 12 }, recoveryCode: { type: "string", maxLength: 40 } }, ["email", "code", "recoveryCode"]) } }, async (req) => {
    const b = req.body as { email: string; code: string; recoveryCode: string };
    return ok(await A.recoverStart(req.ip, b.email, b.code.replace(/\s/g, ""), b.recoveryCode));
  });

  app.post("/app/api/recover/finish", { schema: { body: obj({ resume: TOKEN }, ["resume"]) } }, async (req, reply) => {
    const r = ok(await A.recoverFinish(req.ip, (req.body as { resume: string }).resume));
    setCookie(reply, r.token, LIMITS.recoverySessionMs / 1000);
    return { session: "recovery", next: "Add a passkey on this device." };
  });

  app.post("/app/api/recover/cancel", { schema: { body: obj({ cancel: TOKEN }, ["cancel"]) } }, async (req) => ok(await A.recoverCancel(req.ip, (req.body as { cancel: string }).cancel)));

  /* ----- invitations ----- */

  app.post("/app/api/invites/accept", { schema: { body: obj({ token: TOKEN }, ["token"]) } }, async (req) => {
    const r = ok(await A.acceptInvite(req.ip, tokenOf(req), (req.body as { token: string }).token));
    return { org: { id: r.org.id, name: r.org.name, mode: r.org.mode }, role: r.role };
  });

  app.get("/app/api/options", async () => ({ mode: A.mode, otherDashboard: deps.otherDashboard ?? null, testMode: !!deps.testLink?.url, volumes: VOLUMES, publicUrl: deps.publicUrl ?? null, settlement: SETTLEMENT_ASSETS.map((a) => ({ chain: a.chain, chainName: CHAINS[a.chain].name, symbol: a.symbol })), // Only networks payments can be received on: a merchant is never offered one no customer could pay on.
    networks: deps.engine.payoutNetworks().map((c) => ({ id: c, name: CHAINS[c].name })) }));

  /* ----- an organisation ----- */

  app.get("/app/api/orgs/:org/members", { schema: orgParams }, async (req) => {
    const g = await allow(req, "view");
    const ms = await A.store.members(g.org.id);
    const people = await Promise.all(ms.map(async (m) => ({ id: m.accountId, email: (await A.store.byId(m.accountId))?.email ?? "", role: m.role, addedAt: m.addedAt })));
    const invites = g.member.role === "owner" || g.member.role === "admin" ? (await A.store.invites(g.org.id)).map((i) => ({ email: i.email, role: i.role, expiresAt: i.expiresAt })) : [];
    return { members: people, invites };
  });

  app.post("/app/api/orgs/:org/invites", { schema: { ...orgParams, body: obj({ email: EMAIL, role: { type: "string", enum: [...ROLES] }, proof: PROOF }, ["email", "role", "proof"]) } }, async (req) => {
    const b = req.body as { email: string; role: string; proof: string };
    return ok(await A.invite(req.ip, tokenOf(req), (req.params as { org: string }).org, b.proof, b.email, b.role));
  });

  app.post("/app/api/orgs/:org/members/:id/role", { schema: { ...projParams, body: obj({ role: { type: "string", enum: [...ROLES] }, proof: PROOF }, ["role", "proof"]) } }, async (req) => {
    const p = req.params as { org: string; id: string };
    const b = req.body as { role: string; proof: string };
    return ok(await A.setRole(req.ip, tokenOf(req), p.org, b.proof, p.id, b.role));
  });

  app.post("/app/api/orgs/:org/members/:id/remove", { schema: { ...projParams, body: obj({ proof: PROOF }, ["proof"]) } }, async (req) => {
    const p = req.params as { org: string; id: string };
    return ok(await A.removeMember(req.ip, tokenOf(req), p.org, (req.body as { proof: string }).proof, p.id));
  });

  /* ----- going live (live dashboard only) ----- */

  app.get("/app/api/orgs/:org/limits", { schema: orgParams }, async (req) => {
    const g = await allow(req, "view");
    const first = g.org.projects[0];
    const usage = first ? await deps.engine.limitUsage(first) : null;
    return {
      level: g.org.level ? { tier: g.org.level.tier, perCheckoutCents: g.org.level.perCheckoutCents, monthlyCents: g.org.level.monthlyCents } : null,
      usedCents: usage && usage.window === "month" ? usage.usedCents : 0,
      raise: g.org.raise ? { at: g.org.raise.at, monthlyCents: g.org.raise.monthlyCents } : null,
    };
  });

  app.post(
    "/app/api/orgs/:org/limits/raise",
    { schema: { ...orgParams, body: obj({ monthlyCents: { type: "integer", minimum: 100, maximum: 100_000_000_000 }, note: { type: "string", maxLength: 1000 }, proof: PROOF }, ["monthlyCents", "note", "proof"]) } },
    async (req) => {
      const b = req.body as { monthlyCents: number; note: string; proof: unknown };
      const r = ok(await A.requestRaise(req.ip, tokenOf(req), (req.params as { org: string }).org, b.proof, { monthlyCents: b.monthlyCents, note: b.note }));
      return { raise: { at: r.raise.at, monthlyCents: r.raise.monthlyCents } };
    },
  );

  app.get("/app/api/orgs/:org/review", { schema: orgParams }, async (req) => {
    const g = await allow(req, "view");
    return { mode: g.org.mode ?? "test", review: reviewView(g.org.review) };
  });

  app.post(
    "/app/api/orgs/:org/review",
    {
      schema: {
        ...orgParams,
        body: obj(
          {
            business: obj(
              {
                legalName: { type: "string", maxLength: 200 },
                country: { type: "string", maxLength: 2 },
                website: { type: "string", maxLength: 300 },
                sells: { type: "string", maxLength: 600 },
                monthlyVolume: { type: "string", enum: [...VOLUMES] },
                applicantRole: { type: "string", maxLength: 100 },
              },
              ["legalName", "country", "website", "sells", "monthlyVolume", "applicantRole"],
            ),
            submit: { type: "boolean" },
            proof: PROOF,
          },
          ["business", "submit", "proof"],
        ),
      },
    },
    async (req) => {
      const b = req.body as { business: unknown; submit: boolean; proof: string };
      const r = ok(await A.saveBusiness(req.ip, tokenOf(req), (req.params as { org: string }).org, b.proof, b.business, b.submit));
      return { review: reviewView(r.review) };
    },
  );

  app.get("/app/api/orgs/:org/activity", { schema: orgParams }, async (req) => {
    const g = await allow(req, "view");
    return (await A.store.activity(g.org.id)).map((e) => ({ at: e.at, action: e.action, detail: e.detail ?? null }));
  });

  /* ----- projects ----- */

  app.get("/app/api/orgs/:org/projects", { schema: orgParams }, async (req) => {
    const g = await allow(req, "view");
    return Promise.all(g.org.projects.map(async (id) => projectView(await deps.engine.merchant(id))));
  });

  app.post(
    "/app/api/orgs/:org/projects",
    {
      schema: {
        ...orgParams,
        body: obj(
          {
            name: { type: "string", minLength: 1, maxLength: 80 },
            domain: { type: "string", minLength: 3, maxLength: 253, pattern: "^[a-z0-9.-]+$" },
            webhookUrl: { type: "string", maxLength: 2048 },
            allowedOrigins: { type: "array", minItems: 1, maxItems: 10, items: { type: "string", maxLength: 255 } },
            chain: { type: "string", enum: Object.keys(CHAINS) },
            symbol: { type: "string", enum: ["USDC", "USDT"] },
            address: { type: "string", maxLength: 100 },
            referralCode: { type: "string", pattern: "^[A-Za-z0-9_-]{3,40}$" },
            useCase: { type: "string", enum: [...USE_CASES] },
            // Live projects: a fresh payout address for every payment (an extended public key), or one address chosen knowingly.
            settlementXpub: { type: "string", minLength: 100, maxLength: 120, pattern: "^[A-Za-z0-9]+$" },
            singleAddress: { type: "boolean" },
            proof: PROOF,
          },
          ["name", "chain", "symbol", "address", "proof"],
        ),
      },
    },
    async (req, reply) => {
      const g = await allow(req, "projects.create");
      const b = req.body as { name: string; domain?: string; webhookUrl?: string; allowedOrigins?: string[]; chain: ChainId; symbol: string; address: string; referralCode?: string; useCase?: UseCase; settlementXpub?: string; singleAddress?: boolean };
      // Locked for the whole step, so many requests at once can't pass the limit or drop each other's project.
      const r = await A.store.updateOrg(g.org.id, async (fresh) => {
        if (fresh.projects.length >= LIMITS.maxProjectsPerOrg) throw new Refusal({ refused: `An organisation can have up to ${LIMITS.maxProjectsPerOrg} projects.`, status: 400, code: "INVALID_REQUEST" });
        const input = { name: b.name, ...(b.domain ? { domain: b.domain } : {}), ...(b.webhookUrl ? { webhookUrl: b.webhookUrl } : {}), allowedOrigins: b.allowedOrigins ?? [], settlement: { chain: b.chain, symbol: b.symbol, address: b.address }, ...(b.useCase ? { useCase: b.useCase } : {}), ...(b.settlementXpub ? { settlementXpub: b.settlementXpub } : {}), ...(b.singleAddress ? { singleAddress: true } : {}) };
        // Referral codes belong to live projects: on the live dashboard the code the business arrived with goes on
        // its first project. A code nobody here knows (a typo, or a test project's) is dropped, never a reason to refuse.
        const code = A.mode === "live" && fresh.projects.length === 0 ? (fresh.referral ?? b.referralCode?.toUpperCase()) : undefined;
        const made = code
          ? await deps.engine.registerMerchant({ ...input, referralCode: code }).catch((e: unknown) => (e instanceof EngineError && /referral code/.test(e.message) ? deps.engine.registerMerchant(input) : Promise.reject(e)))
          : await deps.engine.registerMerchant(input);
        // On the test dashboard the code waits on the organisation, for when the business goes live.
        const referral = b.referralCode && !fresh.referral ? { referral: b.referralCode.toUpperCase() } : {};
        const next = { ...fresh, ...referral, projects: [...fresh.projects, made.merchant.id] };
        // The business's limits cover the new project too, counted with the others.
        const limits = levelLimits(next);
        if (limits) await deps.engine.setBusinessLimits(next.projects, limits);
        return { org: next, result: made };
      });
      await audit(req, g.account.id, g.org.id, "project added", `${r.merchant.name} (${r.merchant.id})`);
      // Secrets are shown once, here.
      return reply.code(201).send({ project: projectView(r.merchant), apiKey: r.apiKey, webhookSecret: r.webhookSecret });
    },
  );

  app.get("/app/api/orgs/:org/projects/:id", { schema: projParams }, async (req) => {
    const g = await project(req, "view");
    const money = await deps.payouts.overviewFor(g.merchant.id);
    return json({
      project: projectView(g.merchant),
      sessions: (await deps.engine.recentSessions(g.merchant.id, 50)).map((s) => ({ id: s.id, reference: s.reference, amountCents: s.amountCents, state: shownState(s), createdAt: s.createdAt })),
      balances: money.balances.map((b) => ({ ...b, chainName: CHAINS[b.chain]?.name ?? b.chain, decimals: findVerified(b.chain, b.token)?.decimals ?? null })),
      destinations: money.destinations.map((d) => ({ id: d.id, chain: d.chain, symbol: d.symbol, address: d.address, label: d.label, usableFrom: d.usableFrom })),
      payouts: money.payouts.map((p) => ({ id: p.id, status: p.status, chain: p.chain, symbol: p.symbol, to: p.to, amountCents: p.amountCents, reference: p.reference, createdAt: p.createdAt, requestedBy: p.requestedBy ?? null, approvedBy: p.approvedBy ?? null })),
    });
  });

  // Buyers' names, addresses and contacts are for whoever runs the business or its money. Anyone else on the team sees
  // the payment, and a customer's name or id, never how to reach them.
  const seesPeople = (role: string) => role === "owner" || role === "admin" || role === "finance";
  const customerFor = (role: string, c: Session["customer"]) => {
    if (!c) return null;
    if (seesPeople(role)) return c;
    const { email: _private, ...rest } = c;
    return Object.keys(rest).length ? rest : { name: "Private" };
  };

  /** The latest sales across a business, small enough to ask for every few seconds: they pop up as they happen. */
  app.get("/app/api/orgs/:org/pulse", { schema: orgParams }, async (req) => {
    const g = await allow(req, "view");
    const since = Date.now() - 86_400_000;
    const all = (await Promise.all(g.org.projects.slice(0, 20).map(async (id) => (await deps.engine.recentSessions(id, 20).catch(() => [])).map((s) => ({ s, row: { id: s.id, project: id, reference: s.reference, amountCents: s.amountCents } }))))).flat();
    return {
      paid: all
        .flatMap(({ s, row }) => {
          const at = s.history.find((h) => h.event === "payment_confirmed")?.at;
          return at && at.getTime() > since ? [{ ...row, at }] : [];
        })
        .sort((a, b) => b.at.getTime() - a.at.getTime())
        .slice(0, 10),
      // What the bell counts: paid short, held or stopped. The newest first, and never a flood.
      look: all
        .filter(({ s }) => s.state === "underpaid" || s.state === "held" || s.state === "failed")
        .sort((a, b) => b.s.createdAt.getTime() - a.s.createdAt.getTime())
        .slice(0, 20)
        .map(({ s, row }) => ({ ...row, state: s.state })),
    };
  });

  /* ----- payments: the full list, and everything about one payment for checking it ----- */
  const coinOf = (t: { chain: string; symbol: string; decimals: number } | undefined) => (t ? { symbol: t.symbol, chain: t.chain, chainName: CHAINS[t.chain as keyof typeof CHAINS]?.name ?? t.chain, decimals: t.decimals } : null);
  /** A card payment: who took it, and whether any of it went back. */
  const cardOf = (s: Session) => (s.card?.paid ? { provider: deps.cards?.desk.nameOf(s.card.paid.provider) ?? "your card account", amountCents: s.card.paid.amountCents, refundedCents: s.card.paid.refundedCents, disputed: s.card.paid.disputed } : null);
  /** Where a protected payment stands. Not which wallet paid: the shop never needs it. */
  const holdOf = async (sid: string) => {
    const v = await deps.hold?.view(sid);
    if (!v || v.stage === "waiting") return null;
    const { payer: _payer, ...rest } = v;
    return rest;
  };
  const SALE = obj({ org: ID, id: ID, sid: ID }, ["org", "id", "sid"]);
  const ownSale = async (req: FastifyRequest) => {
    const g = await project(req, "payments.take");
    const s = await deps.engine.sessionFor(g.merchant.id, (req.params as { sid: string }).sid);
    if (!s || !deps.hold) throw new Refusal({ refused: "not found", status: 404, code: "NOT_FOUND" });
    return { g, s, hold: deps.hold };
  };
  app.post("/app/api/orgs/:org/projects/:id/payments/:sid/sent", { schema: { params: SALE, body: obj({ tracking: { type: "string", maxLength: 200 } }, ["tracking"]) } }, async (req) => {
    const { g, s, hold } = await ownSale(req);
    await hold.sent(g.merchant.id, s.id, (req.body as { tracking: string }).tracking);
    await audit(req, g.account.id, g.org.id, "protected order marked as sent", s.id);
    return { ok: true };
  });
  app.post("/app/api/orgs/:org/projects/:id/payments/:sid/say", { schema: { params: SALE, body: obj({ text: { type: "string", minLength: 1, maxLength: 1_000 } }, ["text"]) } }, async (req) => {
    const { s, hold } = await ownSale(req);
    await hold.say(s.id, "shop", (req.body as { text: string }).text);
    return { ok: true };
  });
  app.get("/app/api/orgs/:org/projects/:id/payments", { schema: projParams }, async (req) => {
    const g = await project(req, "view");
    return {
      payments: (await deps.engine.recentSessions(g.merchant.id, 500)).map((s) => ({
        id: s.id,
        reference: s.reference,
        amountCents: s.amountCents,
        priceCents: s.baseCents ?? s.amountCents,
        state: shownState(s),
        createdAt: s.createdAt,
        coin: coinOf(s.quote?.token),
        card: cardOf(s),
        hold: s.hold?.facts?.stage ?? null,
        receivedCents: s.receivedCents ?? null,
        linkId: s.linkId ?? null,
        customer: customerFor(g.member.role, s.customer),
        refundedCents: refundedCents(s, false),
        feeCents: s.state === "settled" ? deps.engine.feeOf(s) : 0,
        settledAt: s.state === "settled" ? ([...s.history].reverse().find((h) => h.state === "settled")?.at ?? null) : null,
      })),
    };
  });
  // A page anyone can open to check this payment is real.
  app.post("/app/api/orgs/:org/projects/:id/payments/:sid/proof", { schema: { params: obj({ org: ID, id: ID, sid: ID }, ["org", "id", "sid"]) } }, async (req) => {
    const g = await project(req, "view");
    return deps.engine.proofLinkFor(g.merchant.id, (req.params as { sid: string }).sid);
  });
  app.get("/app/api/orgs/:org/projects/:id/payments/:sid", { schema: { params: obj({ org: ID, id: ID, sid: ID }, ["org", "id", "sid"]) } }, async (req) => {
    const g = await project(req, "view");
    const s = await deps.engine.sessionFor(g.merchant.id, (req.params as { sid: string }).sid);
    if (!s) throw new Refusal({ refused: "not found", status: 404, code: "NOT_FOUND" });
    const chain = s.quote?.token.chain ?? s.payment?.chain;
    const tx = (h: string, c = chain) => ({ hash: h, url: c ? `${TX_EXPLORERS[c as keyof typeof TX_EXPLORERS] ?? ""}${h}` : null });
    const deliveries = (await deps.engine.webhookDeliveries(g.merchant.id)).filter((o) => (o.event.data as { session_id?: string } | undefined)?.session_id === s.id);
    return {
      payment: {
        id: s.id,
        reference: s.reference,
        state: shownState(s),
        createdAt: s.createdAt,
        expiresAt: s.expiresAt,
        priceCents: s.baseCents ?? s.amountCents,
        customerFeeCents: s.baseCents !== undefined ? s.amountCents - s.baseCents : 0,
        amountCents: s.amountCents,
        receivedCents: s.receivedCents ?? null,
        linkId: s.linkId ?? null,
        coin: coinOf(s.quote?.token),
        card: cardOf(s),
        hold: await holdOf(s.id),
        quotedAmount: s.quote ? s.quote.payAmount.toString() : null,
        how: s.quote ? (s.quote.mode === "deposit" ? "address" : s.quote.mode) : null,
        depositAddress: s.quote?.depositAddress ?? null,
        payTo: s.payTo ?? g.merchant.settlement?.address ?? null,
        settlesIn: coinOf(s.settlementToken),
        deposits: s.deposits.map((d) => ({ ...tx(d.txHash), amount: d.amount.toString(), confirmations: d.depth, counted: d.succeeded && d.canonical, from: d.senders })),
        walletPayments: s.routerEvents.map((e) => ({ ...tx(e.txHash, e.chain), from: e.payer, amount: e.merchantAmount.toString(), counted: e.succeeded && e.canonical })),
        sentToYou: [...(s.forward?.transfers ?? []), ...(s.tunnel?.transfers ?? [])].map((t) => ({ ...tx(t.txHash, t.chain), to: t.to, amount: t.amount.toString(), confirmations: t.depth })),
        sentPending: (s.forward?.hashes ?? []).filter((h) => !(s.forward?.transfers ?? []).some((t) => t.txHash === h)).map((h) => tx(h)),
        duplicates: s.duplicates.filter((h) => !/^(card|protected)_/.test(h)).map((h) => tx(h)),
        paidTwiceByCard: s.duplicates.some((h) => h.startsWith("card_")),
        payer: seesPeople(g.member.role) ? (s.payer ?? null) : null,
        customer: customerFor(g.member.role, s.customer),
        delivery: seesPeople(g.member.role) ? deps.engine.deliveryOf(s) : null,
        /** There are buyer details, and this person's role can't see them. */
        privateDetails: !seesPeople(g.member.role) && !!(s.payer || deps.engine.deliveryOf(s)),
        refundedCents: refundedCents(s, false),
        refundable: s.state === "settled" ? refundableCents(s) : 0,
        refunds: (s.refunds ?? []).map(refundView),
        history: s.history.map((h) => ({ at: h.at, event: h.event, state: h.state })),
        webhooks: deliveries.map((o) => ({ id: o.id, type: o.event.type, createdAt: new Date(o.event.created * 1000).toISOString(), status: o.status, attempts: o.attempts })),
      },
    };
  });

  /* ----- email alerts: each member picks which they get ----- */
  app.get("/app/api/orgs/:org/alerts", { schema: orgParams }, async (req) => {
    const g = await allow(req, "view");
    return { alerts: alertsOf(g.member) };
  });
  app.post("/app/api/orgs/:org/alerts", { schema: { ...orgParams, body: obj({ paid: { type: "boolean" }, attention: { type: "boolean" }, webhooks: { type: "boolean" } }, ["paid", "attention", "webhooks"]) } }, async (req) => {
    const g = await allow(req, "view");
    const b = req.body as AlertPrefs;
    await A.store.putMember({ ...g.member, alerts: { paid: b.paid, attention: b.attention, webhooks: b.webhooks } });
    return { alerts: b };
  });

  /* ----- refunds: the business sends from its own wallet; we record it and check it on the network ----- */
  const refundView = (r: Refund) => ({
    id: r.id,
    amountCents: r.amountCents,
    to: r.to,
    chain: r.chain,
    chainName: CHAINS[r.chain]?.name ?? r.chain,
    symbol: r.symbol,
    amount: r.units.toString(),
    decimals: findVerified(r.chain, r.token)?.decimals ?? null,
    status: r.status,
    tx: r.txHash ? { hash: r.txHash, url: `${TX_EXPLORERS[r.chain as keyof typeof TX_EXPLORERS] ?? ""}${r.txHash}` } : null,
    createdAt: r.createdAt,
    confirmedAt: r.confirmedAt ?? null,
  });
  const SID = { type: "string", pattern: "^[A-Za-z0-9_-]{8,64}$" };
  // The refund link is shown only to people who may send refunds, and only when asked for: whoever opens it chooses
  // where the refund goes.
  const askUrl = (sessionId: string, r: Refund) => {
    const t = refundToken(sessionId, r);
    return t ? `${deps.publicUrl.replace(/[/]+$/, "")}/r/${t}` : null;
  };
  app.post("/app/api/orgs/:org/projects/:id/refunds", { schema: { ...projParams, body: obj({ sessionId: SID, amountCents: { type: "integer", minimum: 1, maximum: 100_000_000 }, to: { type: "string", minLength: 20, maxLength: 100 }, proof: PROOF }, ["sessionId", "amountCents", "proof"]) } }, async (req) => {
    const g = await project(req, "payouts.create");
    const b = req.body as { sessionId: string; amountCents: number; to?: string };
    const r = await deps.engine.startRefund(g.merchant.id, b.sessionId, { amountCents: b.amountCents, ...(b.to ? { to: b.to } : {}) });
    await audit(req, g.account.id, g.org.id, r.status === "asking" ? "refund link made" : "refund started", `${g.merchant.id}: ${b.sessionId} ${r.amountCents}c${r.to ? ` to ${r.to}` : ""}`);
    return { refund: refundView(r), askUrl: askUrl(b.sessionId, r) };
  });
  app.post("/app/api/orgs/:org/projects/:id/refunds/link", { schema: { ...projParams, body: obj({ sessionId: SID, refundId: SID, proof: PROOF }, ["sessionId", "refundId", "proof"]) } }, async (req, reply) => {
    const g = await project(req, "payouts.create");
    const b = req.body as { sessionId: string; refundId: string };
    const r = (await deps.engine.sessionFor(g.merchant.id, b.sessionId))?.refunds?.find((x) => x.id === b.refundId);
    if (!r || r.status !== "asking") return reply.code(404).send({ error: { code: "NOT_FOUND", message: "No refund waiting for an address." } });
    return { askUrl: askUrl(b.sessionId, r) };
  });
  app.post("/app/api/orgs/:org/projects/:id/refunds/confirm", { schema: { ...projParams, body: obj({ sessionId: SID, refundId: SID, txHash: { type: "string", minLength: 10, maxLength: 120 }, proof: PROOF }, ["sessionId", "refundId", "txHash", "proof"]) } }, async (req) => {
    const g = await project(req, "payouts.create");
    const b = req.body as { sessionId: string; refundId: string; txHash: string };
    const r = await deps.engine.confirmRefund(g.merchant.id, b.sessionId, b.refundId, b.txHash);
    if (r.status === "confirmed") await audit(req, g.account.id, g.org.id, "refund confirmed", `${g.merchant.id}: ${b.sessionId} ${b.refundId}`);
    return { status: r.status, problem: r.problem ?? null };
  });
  app.post("/app/api/orgs/:org/projects/:id/refunds/cancel", { schema: { ...projParams, body: obj({ sessionId: SID, refundId: SID, proof: PROOF }, ["sessionId", "refundId", "proof"]) } }, async (req) => {
    const g = await project(req, "payouts.create");
    const b = req.body as { sessionId: string; refundId: string };
    await deps.engine.cancelRefund(g.merchant.id, b.sessionId, b.refundId);
    await audit(req, g.account.id, g.org.id, "refund cancelled", `${g.merchant.id}: ${b.sessionId} ${b.refundId}`);
    return { ok: true };
  });

  app.post("/app/api/orgs/:org/projects/:id/use-case", { schema: { ...projParams, body: obj({ useCase: { type: "string", enum: [...USE_CASES] } }, ["useCase"]) } }, async (req) => {
    const g = await project(req, "projects.develop");
    const m = await deps.engine.updateMerchant(g.merchant.id, { useCase: (req.body as { useCase: UseCase }).useCase });
    return { project: projectView(m) };
  });

  /* ----- webhook log: what was sent, how it went, send again ----- */
  app.get("/app/api/orgs/:org/projects/:id/webhooks", { schema: projParams }, async (req) => {
    const g = await project(req, "projects.develop");
    return {
      deliveries: (await deps.engine.webhookDeliveries(g.merchant.id)).slice(0, 50).map((o) => ({
        id: o.id,
        type: o.event.type,
        sessionId: (o.event.data as { session_id?: string } | undefined)?.session_id ?? null,
        createdAt: new Date(o.event.created * 1000).toISOString(),
        status: o.status,
        attempts: o.attempts,
        sample: !!o.sample,
        nextAt: o.status === "pending" ? o.nextAt : null,
        problem: o.status === "delivered" || o.status === "skipped" ? null : o.lastError ? testProblem(0, o.lastError) : o.attempts > 0 ? testProblem(500, null) : null,
      })),
    };
  });
  app.post("/app/api/orgs/:org/projects/:id/webhooks/:event/resend", { schema: { params: obj({ org: ID, id: ID, event: ID }, ["org", "id", "event"]) } }, async (req) => {
    const g = await project(req, "projects.develop");
    await deps.engine.redeliver(g.merchant.id, (req.params as { event: string }).event);
    await audit(req, g.account.id, g.org.id, "webhook sent again", g.merchant.id);
    return { ok: true };
  });

  /* ----- payment links and invoices ----- */
  const linkView = (l: PaymentLink) => ({
    ...l,
    url: `${deps.publicUrl.replace(/[/]+$/, "")}/l/${l.id}`,
  });
  const invoiceMail = (m: { name: string; domain: string }, l: PaymentLink, to: string) => {
    const n = (l.parts ?? []).filter((p) => p.askedAt).length;
    const part = l.parts?.[n - 1];
    return {
      to,
      merchantName: m.name,
      domain: m.domain,
      label: l.label,
      reference: l.reference,
      totalCents: l.amountCents,
      ...(l.items ? { items: l.items } : {}),
      url: linkView(l).url,
      ...(l.bill && !l.bill.ended ? { dueAt: l.bill.dueAt } : {}),
      ...(l.expiresAt ? { expiresAt: l.expiresAt } : {}),
      ...(l.parts && part ? { part: { number: n, of: l.parts.length, label: part.label, amountCents: part.amountCents } } : {}),
    };
  };
  app.get("/app/api/orgs/:org/projects/:id/links", { schema: projParams }, async (req) => {
    const g = await project(req, "view");
    const all = (await deps.engine.links(g.merchant.id)).map(linkView);
    if (seesPeople(g.member.role)) return { links: all };
    // Who an invoice went to is a buyer's detail too.
    return { links: all.map(({ partsTo: _p, ...l }) => (l.bill ? { ...l, bill: { ...l.bill, to: undefined } } : l)) };
  });
  const CENTS = { type: "integer", minimum: 1, maximum: 100_000_000 };
  const PICTURE = { type: "string", pattern: "^imgt?_[A-Za-z0-9_-]{6,64}$" };
  const PAGE = obj({ description: { type: "string", maxLength: 2000 }, photos: { type: "array", maxItems: IMAGE_LIMITS.photos, items: PICTURE }, delivery: { type: "boolean" } }, []);
  type PageInput = { description?: string; photos?: string[]; delivery?: boolean };
  app.post(
    "/app/api/orgs/:org/projects/:id/links",
    {
      schema: {
        ...projParams,
        body: obj(
          {
            amountCents: { type: "integer", minimum: 0, maximum: 100_000_000 },
            label: { type: "string", minLength: 1, maxLength: 120 },
            reference: { type: "string", maxLength: 100 },
            once: { type: "boolean" },
            custom: obj({ minCents: CENTS, maxCents: CENTS }, ["minCents", "maxCents"]),
            items: { type: "array", maxItems: 20, items: obj({ label: { type: "string", minLength: 1, maxLength: 120 }, quantity: { type: "integer", minimum: 1, maximum: 10_000 }, unitCents: CENTS }, ["label", "quantity", "unitCents"]) },
            expiresAt: { type: "string", format: "date-time", maxLength: 40 },
            maxPayments: { type: "integer", minimum: 1, maximum: 500 },
            sendTo: EMAIL,
            // An invoice only: paid in these parts, in order. Later parts go out when the business asks for them.
            parts: { type: "array", minItems: 2, maxItems: 6, items: obj({ label: { type: "string", minLength: 1, maxLength: 120 }, amountCents: CENTS }, ["label", "amountCents"]) },
            // A reusable link only: a page with photos and a description before the checkout.
            page: PAGE,
            // With sendTo: remind them by email around this date until it's paid.
            dueAt: { type: "string", format: "date-time", maxLength: 40 },
          },
          ["label"],
        ),
      },
    },
    async (req, reply) => {
      const g = await project(req, "projects.develop");
      const b = req.body as { amountCents?: number; label: string; reference?: string; once?: boolean; custom?: { minCents: number; maxCents: number }; items?: LinkItem[]; expiresAt?: string; maxPayments?: number; sendTo?: string; dueAt?: string; parts?: { label: string; amountCents: number }[]; page?: PageInput };
      if (b.sendTo && !b.once) return reply.code(400).send({ error: { code: "INVALID_REQUEST", message: "Only an invoice can be emailed." } });
      const l = await deps.engine.createLink(g.merchant.id, {
        label: b.label,
        ...(b.amountCents ? { amountCents: b.amountCents } : {}),
        ...(b.reference ? { reference: b.reference } : {}),
        ...(b.once ? { once: true } : {}),
        ...(b.custom ? { custom: b.custom } : {}),
        ...(b.items?.length ? { items: b.items } : {}),
        ...(b.expiresAt ? { expiresAt: new Date(b.expiresAt) } : {}),
        ...(b.maxPayments ? { maxPayments: b.maxPayments } : {}),
        ...(b.parts ? { parts: b.parts, ...(b.sendTo ? { partsTo: b.sendTo } : {}) } : {}),
        ...(b.page ? { page: b.page } : {}),
        ...(b.sendTo && b.dueAt ? { bill: { to: b.sendTo, dueAt: new Date(b.dueAt) } } : {}),
      });
      await audit(req, g.account.id, g.org.id, b.once ? "invoice made" : "payment link made", `${g.merchant.id} ${l.id}`);
      const view = linkView(l);
      let emailed: { sent: boolean; error?: string } | undefined;
      if (b.sendTo) {
        emailed = await A.mailInvoice(g.org.id, invoiceMail(g.merchant, l, b.sendTo));
        if (emailed.sent) await audit(req, g.account.id, g.org.id, "invoice emailed", `${g.merchant.id} ${l.id}`);
      }
      return reply.code(201).send({ link: view, ...(emailed ? { emailed } : {}) });
    },
  );
  app.post("/app/api/orgs/:org/projects/:id/links/:link/stop-reminders", { schema: { params: obj({ org: ID, id: ID, link: ID }, ["org", "id", "link"]) } }, async (req) => {
    const g = await project(req, "projects.develop");
    const l = await deps.engine.stopReminders(g.merchant.id, (req.params as { link: string }).link);
    await audit(req, g.account.id, g.org.id, "invoice reminders stopped", `${g.merchant.id} ${l.id}`);
    return { link: linkView(l) };
  });
  app.post("/app/api/orgs/:org/projects/:id/links/:link/page", { schema: { params: obj({ org: ID, id: ID, link: ID }, ["org", "id", "link"]), body: PAGE } }, async (req) => {
    const g = await project(req, "projects.develop");
    const l = await deps.engine.setLinkPage(g.merchant.id, (req.params as { link: string }).link, req.body as PageInput);
    await audit(req, g.account.id, g.org.id, "sale page changed", `${g.merchant.id} ${l.id}`);
    return { link: linkView(l) };
  });
  // Pictures travel as text inside the request, so test mode's private link carries them like anything else.
  app.post("/app/api/orgs/:org/projects/:id/images", { bodyLimit: PICTURE_BODY, schema: { ...projParams, body: obj({ data: { type: "string", minLength: 100, maxLength: PICTURE_BODY, pattern: "^[A-Za-z0-9+/]+={0,2}$" } }, ["data"]) } }, async (req, reply) => {
    const g = await project(req, "projects.develop");
    return reply.code(201).send(await deps.engine.addImage(g.merchant.id, Buffer.from((req.body as { data: string }).data, "base64")));
  });
  app.get("/app/api/orgs/:org/projects/:id/images/:img", { schema: { params: obj({ org: ID, id: ID, img: PICTURE }, ["org", "id", "img"]) } }, async (req) => {
    const g = await project(req, "view");
    const data = await deps.engine.imageFor(g.merchant.id, (req.params as { img: string }).img);
    if (!data) throw new Refusal({ refused: "not found", status: 404, code: "NOT_FOUND" });
    return { data: Buffer.from(data).toString("base64") };
  });
  app.post("/app/api/orgs/:org/projects/:id/profile", { schema: { ...projParams, body: obj({ logo: PICTURE, about: { type: "string", maxLength: 300 }, instagram: { type: "string", maxLength: 40 }, tiktok: { type: "string", maxLength: 40 }, x: { type: "string", maxLength: 40 } }, []) } }, async (req) => {
    const g = await project(req, "projects.develop");
    const m = await deps.engine.setProfile(g.merchant.id, req.body as ShopProfile);
    await audit(req, g.account.id, g.org.id, "shop profile changed", g.merchant.id);
    return { project: projectView(m) };
  });
  // The next part of an invoice: refused until the part before it is paid, so a balance never goes out early.
  app.post(
    "/app/api/orgs/:org/projects/:id/links/:link/next-part",
    { schema: { params: obj({ org: ID, id: ID, link: ID }, ["org", "id", "link"]), body: obj({ sendTo: EMAIL, dueAt: { type: "string", format: "date-time", maxLength: 40 } }, []) } },
    async (req) => {
      const g = await project(req, "projects.develop");
      const b = req.body as { sendTo?: string; dueAt?: string };
      const { link: l, to } = await deps.engine.askNextPart(g.merchant.id, (req.params as { link: string }).link, { ...(b.sendTo ? { to: b.sendTo } : {}), ...(b.dueAt ? { dueAt: new Date(b.dueAt) } : {}) });
      await audit(req, g.account.id, g.org.id, "next part of an invoice asked for", `${g.merchant.id} ${l.id}`);
      const emailed = to ? await A.mailInvoice(g.org.id, invoiceMail(g.merchant, l, to)) : undefined;
      return { link: linkView(l), ...(emailed ? { emailed } : {}) };
    },
  );
  /* ----- billing plans: an invoice emailed every week or month ----- */
  app.get("/app/api/orgs/:org/projects/:id/plans", { schema: projParams }, async (req) => {
    const g = await project(req, "view");
    const plans = await deps.engine.plans(g.merchant.id);
    return { plans: seesPeople(g.member.role) ? plans : plans.map((p) => ({ ...p, customer: "Private" })) };
  });
  app.post(
    "/app/api/orgs/:org/projects/:id/plans",
    {
      schema: {
        ...projParams,
        body: obj(
          {
            label: { type: "string", minLength: 1, maxLength: 120 },
            amountCents: { type: "integer", minimum: 100, maximum: 100_000_000 },
            items: { type: "array", maxItems: 20, items: obj({ label: { type: "string", minLength: 1, maxLength: 120 }, quantity: { type: "integer", minimum: 1, maximum: 10_000 }, unitCents: { type: "integer", minimum: 1, maximum: 100_000_000 } }, ["label", "quantity", "unitCents"]) },
            every: { type: "string", enum: ["week", "month"] },
            customer: EMAIL,
            dueDays: { type: "integer", minimum: 1, maximum: 60 },
            startAt: { type: "string", format: "date-time" },
            maxInvoices: { type: "integer", minimum: 1, maximum: 520 },
          },
          ["label", "every", "customer"],
        ),
      },
    },
    async (req, reply) => {
      // Making a plan sets up invoices to an outside address on a schedule: the same people who make links.
      const g = await project(req, "projects.develop");
      const b = req.body as { label: string; amountCents?: number; items?: LinkItem[]; every: "week" | "month"; customer: string; dueDays?: number; startAt?: string; maxInvoices?: number };
      const plan = await deps.engine.createPlan(g.merchant.id, {
        label: b.label,
        every: b.every,
        customer: b.customer,
        ...(b.items?.length ? { items: b.items } : { amountCents: b.amountCents as number }),
        ...(b.dueDays ? { dueDays: b.dueDays } : {}),
        ...(b.startAt ? { startAt: new Date(b.startAt) } : {}),
        ...(b.maxInvoices ? { maxInvoices: b.maxInvoices } : {}),
      });
      await audit(req, g.account.id, g.org.id, "billing plan made", `${g.merchant.id} ${plan.id}`);
      return reply.code(201).send({ plan });
    },
  );
  app.post("/app/api/orgs/:org/projects/:id/plans/:plan/cancel", { schema: { params: obj({ org: ID, id: ID, plan: { type: "string", maxLength: 80 } }, ["org", "id", "plan"]) } }, async (req) => {
    const g = await project(req, "projects.develop");
    const plan = await deps.engine.cancelPlan(g.merchant.id, (req.params as { plan: string }).plan);
    await audit(req, g.account.id, g.org.id, "billing plan stopped", `${g.merchant.id} ${plan.id}`);
    return { plan };
  });

  /* ----- the till: a sale shown as a code on the shop's screen ----- */
  app.post(
    "/app/api/orgs/:org/projects/:id/till",
    { schema: { ...projParams, body: obj({ amountCents: { type: "integer", minimum: 100, maximum: 100_000_000 }, note: { type: "string", maxLength: 60 } }, ["amountCents"]) } },
    async (req, reply) => {
      const g = await project(req, "payments.take");
      const b = req.body as { amountCents: number; note?: string };
      const sale = await deps.engine.tillCheckout(g.merchant.id, b.amountCents, b.note, g.account.id);
      await audit(req, g.account.id, g.org.id, "till sale started", `${g.merchant.id} ${sale.id}`);
      return reply.code(201).send({ sale: { ...sale, merchantName: g.merchant.name } });
    },
  );
  app.get("/app/api/orgs/:org/projects/:id/till/:sale", { schema: { params: obj({ org: ID, id: ID, sale: { type: "string", maxLength: 80 } }, ["org", "id", "sale"]) } }, async (req) => {
    const g = await project(req, "payments.take");
    return { sale: await deps.engine.tillStatus(g.merchant.id, (req.params as { sale: string }).sale) };
  });
  app.post("/app/api/orgs/:org/projects/:id/links/:link/active", { schema: { params: obj({ org: ID, id: ID, link: { type: "string", maxLength: 80 } }, ["org", "id", "link"]), body: obj({ active: { type: "boolean" } }, ["active"]) } }, async (req) => {
    const g = await project(req, "projects.develop");
    const l = await deps.engine.setLinkActive(g.merchant.id, (req.params as { link: string }).link, (req.body as { active: boolean }).active);
    await audit(req, g.account.id, g.org.id, l.active ? "payment link turned on" : "payment link turned off", `${g.merchant.id} ${l.id}`);
    return { link: linkView(l) };
  });

  // Checkout settings: what customers see and can pay with. Changes nothing about where money goes.
  app.post(
    "/app/api/orgs/:org/projects/:id/settings",
    {
      schema: {
        ...projParams,
        body: obj({
          networks: { type: "array", minItems: 1, maxItems: 20, items: { type: "string", maxLength: 20 } },
          checkoutMinutes: { type: "integer", minimum: 15, maximum: 1440 },
          color: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" },
          customerPaysFee: { type: "boolean" },
          protect: obj({ sendDays: { type: "integer", minimum: 1, maximum: 30 }, checkDays: { type: "integer", minimum: 2, maximum: 30 } }, ["sendDays", "checkDays"]),
        }),
      },
    },
    async (req) => {
      const g = await project(req, "projects.develop");
      const b = req.body as { networks?: ChainId[]; checkoutMinutes?: number; color?: string; customerPaysFee?: boolean; protect?: { sendDays: number; checkDays: number } };
      const m = await deps.engine.updateMerchant(g.merchant.id, { settings: { ...(b.networks ? { networks: b.networks } : {}), ...(b.checkoutMinutes ? { checkoutMinutes: b.checkoutMinutes } : {}), ...(b.color ? { color: b.color } : {}), ...(b.customerPaysFee ? { customerPaysFee: true } : {}), ...(b.protect ? { protect: b.protect } : {}) } });
      await audit(req, g.account.id, g.org.id, "checkout settings changed", g.merchant.id);
      return { project: projectView(m) };
    },
  );

  // Where payment updates go. A change is audited and needs a fresh passkey touch, like a key.
  app.post("/app/api/orgs/:org/projects/:id/webhook", { schema: { ...projParams, body: obj({ webhookUrl: { type: "string", minLength: 8, maxLength: 2048 }, proof: PROOF }, ["webhookUrl", "proof"]) } }, async (req) => {
    const g = await project(req, "keys.manage");
    const m = await deps.engine.updateMerchant(g.merchant.id, { webhookUrl: (req.body as { webhookUrl: string }).webhookUrl });
    await audit(req, g.account.id, g.org.id, "webhook address changed", g.merchant.id);
    return { project: projectView(m) };
  });

  const testSends = new BoundedMap<string, Bucket>(10_000);
  app.post("/app/api/orgs/:org/projects/:id/webhook/test", { schema: projParams }, async (req) => {
    const g = await project(req, "projects.develop");
    const t = take(testSends.get(g.merchant.id), TEST_SEND, Date.now());
    testSends.set(g.merchant.id, t.bucket);
    if (!t.allowed) throw new Refusal({ refused: `Wait ${Math.ceil(t.retryAfterMs / 1000)} seconds before sending another test.`, status: 429, code: "RATE_LIMITED" });
    if (!g.merchant.webhookUrl) throw new Refusal({ refused: "Add a webhook address first.", status: 400, code: "INVALID_REQUEST" });
    const r = await deps.engine.sendTestWebhook(g.merchant.id);
    return { delivered: r.delivered, status: r.status, problem: r.delivered ? null : testProblem(r.status, r.error), eventId: r.eventId, ms: r.ms };
  });

  /** A made-up event of one type, test mode only. Shares the test send limit. */
  app.post("/app/api/orgs/:org/projects/:id/webhook/sample", { schema: { ...projParams, body: obj({ type: { type: "string", enum: [...SUBSCRIBABLE_EVENTS] } }, ["type"]) } }, async (req) => {
    const g = await project(req, "projects.develop");
    if (deps.engine.livemode) throw new Refusal({ refused: "Sample events are sent from test mode only, so a made-up payment never reaches your live server.", status: 403, code: "FORBIDDEN" });
    const t = take(testSends.get(g.merchant.id), TEST_SEND, Date.now());
    testSends.set(g.merchant.id, t.bucket);
    if (!t.allowed) throw new Refusal({ refused: `Wait ${Math.ceil(t.retryAfterMs / 1000)} seconds before sending another test.`, status: 429, code: "RATE_LIMITED" });
    const r = await deps.engine.sendSampleWebhook(g.merchant.id, (req.body as { type: string }).type);
    return { delivered: r.delivered, status: r.status, problem: r.delivered ? null : testProblem(r.status, r.error), eventId: r.eventId, ms: r.ms };
  });

  app.post("/app/api/orgs/:org/projects/:id/webhook/events", { schema: { ...projParams, body: obj({ events: { type: "array", minItems: 1, maxItems: 30, items: { type: "string", enum: [...SUBSCRIBABLE_EVENTS] } }, proof: PROOF }, ["events", "proof"]) } }, async (req) => {
    const g = await project(req, "keys.manage");
    const m = await deps.engine.setWebhookEvents(g.merchant.id, (req.body as { events: string[] }).events);
    await audit(req, g.account.id, g.org.id, "webhook events changed", `${g.merchant.id}: ${m.webhookEvents ? m.webhookEvents.join(" ") : "all"}`);
    return { project: projectView(m) };
  });

  app.post("/app/api/orgs/:org/projects/:id/webhook/secret", { schema: { ...projParams, body: obj({ proof: PROOF }, ["proof"]) } }, async (req) => {
    const g = await project(req, "keys.manage");
    const webhookSecret = await deps.engine.rotateWebhookSecret(g.merchant.id);
    await audit(req, g.account.id, g.org.id, "webhook signing secret replaced", g.merchant.id);
    return { webhookSecret, project: projectView(await deps.engine.merchant(g.merchant.id)) };
  });

  app.post("/app/api/orgs/:org/projects/:id/rotate-key", { schema: { ...projParams, body: obj({ proof: PROOF }, ["proof"]) } }, async (req) => {
    const g = await project(req, "keys.manage");
    const apiKey = await deps.engine.rotateApiKey(g.merchant.id);
    await audit(req, g.account.id, g.org.id, "API key replaced", g.merchant.id);
    return { apiKey };
  });

  app.post("/app/api/orgs/:org/projects/:id/restricted-keys", { schema: { ...projParams, body: obj({ label: { type: "string", minLength: 1, maxLength: 60 }, scopes: { type: "array", minItems: 1, maxItems: 4, items: { type: "string", enum: [...API_SCOPES] } }, proof: PROOF }, ["label", "scopes", "proof"]) } }, async (req) => {
    const g = await project(req, "keys.manage");
    const b = req.body as { label: string; scopes: ApiScope[] };
    const k = await deps.engine.issueRestrictedKey(g.merchant.id, b);
    await audit(req, g.account.id, g.org.id, "restricted key created", `${g.merchant.id}: ${k.key_id}`);
    return k;
  });

  app.post("/app/api/orgs/:org/projects/:id/restricted-keys/revoke", { schema: { ...projParams, body: obj({ keyId: { type: "string", pattern: "^[A-Za-z0-9]{12}$" }, proof: PROOF }, ["keyId", "proof"]) } }, async (req) => {
    const g = await project(req, "keys.manage");
    const keyId = (req.body as { keyId: string }).keyId;
    await deps.engine.revokeRestrictedKey(g.merchant.id, keyId);
    await audit(req, g.account.id, g.org.id, "restricted key revoked", `${g.merchant.id}: ${keyId}`);
    return { project: projectView(await deps.engine.merchant(g.merchant.id)) };
  });

  /* ----- API request log: what this project's servers called, newest first ----- */
  app.get("/app/api/orgs/:org/projects/:id/requests", { schema: projParams }, async (req) => {
    const g = await project(req, "projects.develop");
    return {
      requests: (await deps.engine.requestLog(g.merchant.id, 100)).map((r) => ({ id: r.id, at: r.at.toISOString(), method: r.method, path: r.path, status: r.status, ms: r.ms, key: r.key, requestId: r.requestId })),
    };
  });

  app.post("/app/api/orgs/:org/projects/:id/settlement", { schema: { ...projParams, body: obj({ address: { type: "string", maxLength: 100 }, proof: PROOF }, ["address", "proof"]) } }, async (req) => {
    const g = await project(req, "addresses.manage");
    const m = await deps.engine.changeSettlement(g.merchant.id, (req.body as { address: string }).address);
    await audit(req, g.account.id, g.org.id, "settlement address changed", `${g.merchant.id}: ${m.settlement.address}`);
    return projectView(m);
  });

  // Where Bitcoin payments are paid out, in Bitcoin. Same checks and the same 24 hour hold as the main payout address.
  app.post("/app/api/orgs/:org/projects/:id/coin-payout", { schema: { ...projParams, body: obj({ chain: { type: "string", enum: [...SAME_COIN_CHAINS] }, address: { type: "string", minLength: 14, maxLength: 100 }, proof: PROOF }, ["chain", "address", "proof"]) } }, async (req) => {
    const g = await project(req, "addresses.manage");
    const b = req.body as { chain: ChainId; address: string };
    const set = await deps.engine.setCoinPayout(g.merchant.id, b.chain, b.address);
    await audit(req, g.account.id, g.org.id, "coin payout address changed", `${g.merchant.id}: ${b.chain} ${set.address}`);
    return projectView(await deps.engine.merchant(g.merchant.id));
  });

  // The business's own accounts with card providers. The key decides whose account is paid, so it takes what a payout address takes.
  const cardSettings = async (id: string) => ({ cards: deps.cards?.on ? await deps.cards.desk.overview(id) : null });
  const cardsOn = () => {
    if (!deps.cards?.on) throw new Refusal({ refused: "not found", status: 404, code: "NOT_FOUND" });
    return deps.cards.desk;
  };
  const PROVIDER = { type: "string", pattern: "^[a-z]{2,20}$" };
  app.get("/app/api/orgs/:org/projects/:id/cards", { schema: projParams }, async (req) => cardSettings((await project(req, "view")).merchant.id));
  app.post("/app/api/orgs/:org/projects/:id/cards", { schema: { ...projParams, body: obj({ provider: PROVIDER, key: { type: "string", minLength: 10, maxLength: 300 }, proof: PROOF }, ["provider", "key", "proof"]) } }, async (req) => {
    const g = await project(req, "addresses.manage");
    const b = req.body as { provider: string; key: string };
    await cardsOn().connect(g.merchant.id, b.provider, b.key);
    await audit(req, g.account.id, g.org.id, "card account connected", `${g.merchant.id}: ${b.provider}`);
    return cardSettings(g.merchant.id);
  });
  app.post("/app/api/orgs/:org/projects/:id/cards/remove", { schema: { ...projParams, body: obj({ provider: PROVIDER, proof: PROOF }, ["provider", "proof"]) } }, async (req) => {
    const g = await project(req, "addresses.manage");
    const { provider } = req.body as { provider: string };
    await cardsOn().disconnect(g.merchant.id, provider);
    await audit(req, g.account.id, g.org.id, "card account removed", `${g.merchant.id}: ${provider}`);
    return cardSettings(g.merchant.id);
  });

  // Read-only income records for a lender, landlord or accountant. Making one shows income outside, so it is asked
  // for with a passkey touch, by those who handle the money.
  app.get("/app/api/orgs/:org/projects/:id/income-shares", { schema: projParams }, async (req) => {
    const g = await project(req, "income.view");
    return { shares: (await deps.engine.incomeShares(g.merchant.id)).map(({ share, url }) => ({ ...share, url })) };
  });
  app.post("/app/api/orgs/:org/projects/:id/income-shares", { schema: { ...projParams, body: obj({ label: { type: "string", minLength: 1, maxLength: 120 }, months: { type: "integer", enum: [3, 6, 12] }, days: { type: "integer", minimum: 1, maximum: 90 }, proof: PROOF }, ["label", "months", "days", "proof"]) } }, async (req, reply) => {
    const g = await project(req, "income.share");
    const b = req.body as { label: string; months: number; days: number };
    const { share, url } = await deps.engine.shareIncome(g.merchant.id, b);
    await audit(req, g.account.id, g.org.id, "income record shared", `${g.merchant.id} ${share.id}: ${share.label}`);
    return reply.code(201).send({ share: { ...share, url } });
  });
  app.post("/app/api/orgs/:org/projects/:id/income-shares/:share/off", { schema: { params: obj({ org: ID, id: ID, share: ID }, ["org", "id", "share"]) } }, async (req) => {
    const g = await project(req, "income.view");
    const share = (req.params as { share: string }).share;
    await deps.engine.unshareIncome(g.merchant.id, share);
    await audit(req, g.account.id, g.org.id, "income record turned off", `${g.merchant.id} ${share}`);
    return { ok: true };
  });
  // Where payments on other EVM networks are paid out, on those networks. Same checks and hold as the main address.
  app.post("/app/api/orgs/:org/projects/:id/network-payouts", { schema: { ...projParams, body: obj({ chains: { type: "array", minItems: 1, maxItems: 10, uniqueItems: true, items: { type: "string", enum: deps.engine.payoutNetworks() } }, address: { type: "string", minLength: 32, maxLength: 44 }, proof: PROOF }, ["chains", "address", "proof"]) } }, async (req) => {
    const g = await project(req, "addresses.manage");
    const b = req.body as { chains: ChainId[]; address: string };
    const m = await deps.engine.setNetworkPayouts(g.merchant.id, b.chains, b.address);
    await audit(req, g.account.id, g.org.id, "network payout address changed", `${g.merchant.id}: ${b.chains.join(", ")} ${b.address}`);
    return projectView(m);
  });
  app.post("/app/api/orgs/:org/projects/:id/network-payouts/remove", { schema: { ...projParams, body: obj({ chain: { type: "string", enum: [...new Set([...deps.engine.payoutNetworks(), "solana"])] }, proof: PROOF }, ["chain", "proof"]) } }, async (req) => {
    const g = await project(req, "addresses.manage");
    const b = req.body as { chain: ChainId };
    const m = await deps.engine.removeNetworkPayout(g.merchant.id, b.chain);
    await audit(req, g.account.id, g.org.id, "network payout address removed", `${g.merchant.id}: ${b.chain}`);
    return projectView(m);
  });

  app.post("/app/api/orgs/:org/projects/:id/destinations", { schema: { ...projParams, body: obj({ chain: { type: "string", enum: Object.keys(CHAINS) }, symbol: { type: "string", enum: ["USDC", "USDT"] }, address: { type: "string", maxLength: 100 }, label: { type: "string", maxLength: 60 }, proof: PROOF }, ["chain", "symbol", "address", "proof"]) } }, async (req) => {
    const g = await project(req, "addresses.manage");
    const b = req.body as { chain: ChainId; symbol: string; address: string; label?: string };
    const d = await deps.payouts.addDestinationFor(g.merchant.id, { chain: b.chain, symbol: b.symbol, address: b.address, ...(b.label ? { label: b.label } : {}) });
    await audit(req, g.account.id, g.org.id, "payout address added", `${g.merchant.id}: ${d.address}`);
    return d;
  });

  app.post("/app/api/orgs/:org/projects/:id/payouts", { schema: { ...projParams, body: obj({ destinationId: { type: "string", maxLength: 64 }, amount: { type: "string", maxLength: 24 }, reference: { type: "string", minLength: 1, maxLength: 100 }, idempotencyKey: { type: "string", minLength: 8, maxLength: 128 }, proof: PROOF }, ["destinationId", "amount", "reference", "idempotencyKey", "proof"]) } }, async (req, reply) => {
    const g = await project(req, "payouts.create");
    const b = req.body as { destinationId: string; amount: string; reference: string; idempotencyKey: string };
    const p = await deps.payouts.createPayoutFor(g.merchant.id, { destination_id: b.destinationId, amount: b.amount, reference: b.reference }, b.idempotencyKey, g.account.id);
    await audit(req, g.account.id, g.org.id, "payout requested", `${g.merchant.id}: ${p.id} ${p.amountCents} cents${p.status === "pending_approval" ? ", waiting for a second person" : ""}`);
    return reply.code(201).send(json({ id: p.id, status: p.status, amountCents: p.amountCents, needsSecondPerson: p.status === "pending_approval" }));
  });

  app.post("/app/api/orgs/:org/projects/:id/payouts/:payout/approve", { schema: { params: obj({ org: ID, id: ID, payout: ID }, ["org", "id", "payout"]), body: obj({ proof: PROOF }, ["proof"]) } }, async (req) => {
    const g = await project(req, "payouts.approve");
    const p = await deps.payouts.approveByMember(g.merchant.id, (req.params as { payout: string }).payout, g.account.id);
    await audit(req, g.account.id, g.org.id, "payout approved", `${g.merchant.id}: ${p.id}`);
    return json({ id: p.id, status: p.status });
  });

  /* ----- the dashboard's pages ----- */
  if (deps.dist) {
    const dist = deps.dist;
    const page = async (_req: FastifyRequest, reply: FastifyReply) => {
      const html = await readFile(join(dist, "index.html"), "utf8").catch(() => null);
      if (!html) return reply.code(503).type("text/plain").send("dashboard not built: pnpm --filter @recievr/app build");
      return reply.header("content-security-policy", PAGE_CSP).type("text/html; charset=utf-8").send(html);
    };
    for (const p of PAGES) app.get(p, page);
    app.get("/assets/:file", (req, reply) => sendBuilt(req, reply, dist, "public, max-age=31536000, immutable"));
  }

  return app;
}
