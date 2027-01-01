/**
 * The owner dashboard: a separate server on its own port and its own
 * origin (for example a hidden subdomain), usually behind a reverse proxy.
 *
 *   sign-in     passkey only, for at most two owner emails; cookie session
 *   reads       projects, payments, payouts, webhook deliveries, activity
 *   changes     every change needs the session plus a same-origin request
 *               with the dashboard's header (no cross-site forgery);
 *               changes to keys, money or where money goes also need a
 *               fresh passkey touch
 *
 * Secrets (API key, webhook secret, approval key) are shown once in the
 * response that creates them and are never readable again.
 */
import { sendBuilt } from "./built-files.js";
import { levelLimits, type Accounts, type Org } from "./accounts.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { safeRequestLog } from "./log-safe.js";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { API_SCOPES, CHAINS, SETTLEMENT_ASSETS, settlementUnlocksAt, type ApiScope, type ChainId } from "@recievr/core";
import { EngineError, type RecievrEngine, type Merchant, type Outflows, type PayoutService, type Reconciler, type Session, RevenueService } from "@recievr/engine";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { decodeCredentialPublicKey } from "@simplewebauthn/server/helpers";
import type { SignerApprovals, SignerAssertion } from "./adapters.js";
import type { HoldDesk } from "@recievr/hold";
import { holdProblem } from "./hold.js";
import { LocalError, type LocalDesk, type LocalPartners, type NewPartner } from "@recievr/local";
import type { OwnerAuth, OwnerSession, OwnerStore, Refused } from "./owner.js";

export type AdminDeps = {
  /** This is the sandbox server: the dashboard says so on every page. */
  sandbox?: boolean;
  engine: RecievrEngine;
  payouts: PayoutService;
  auth: OwnerAuth;
  owner: OwnerStore;
  /** The address projects call (the public Recievr API), shown in setup instructions. */
  publicUrl?: string;
  /** Built dashboard (apps/recievr-admin/dist). */
  dist?: string;
  /** Whether sign-in alerts are being emailed (shown on the security screen). */
  alertsOn?: boolean;
  trustProxy?: boolean;
  /** Optional allowlist of client addresses. */
  allowIps?: string[];
  logger?: boolean;
  /** The signer, for payouts it holds until an owner approves with a passkey. */
  signer?: { approvals(): Promise<SignerApprovals>; decide(id: string, action: "approve" | "reject", assertion?: SignerAssertion): Promise<void> };
  /** The dashboard's passkey site, which the signer's approver entries must name. */
  approverSite?: { origin: string; rpId: string };
  /** The switch that stops all money going out. */
  outflows?: Outflows;
  /** The books against themselves and the chain. */
  reconciler?: Reconciler;
  /** Recievr's own fees. */
  revenue?: RevenueService;
  /** Live merchant accounts, for reviewing business details and setting limits on one business (live server only). */
  accounts?: Accounts;
  /** Paying with local money: the payments a person has to settle. Absent while it's off. */
  local?: Pick<LocalDesk, "disputes" | "decide" | "askToConfirm">;
  /** Protected payments a buyer says are wrong. Absent while it's off. */
  hold?: Pick<HoldDesk, "disputes" | "decide">;
  /** Who may take those payments. */
  partners?: LocalPartners;
};

/**
 * A passkey's public key as the signer's config takes it (SPKI, base64), from
 * the COSE key stored at registration. P-256 and Ed25519; null for others.
 */
export function passkeySpki(coseBase64url: string): string | null {
  try {
    const k = decodeCredentialPublicKey(Buffer.from(coseBase64url, "base64url")) as Map<number, unknown>;
    const kty = k.get(1);
    const crv = k.get(-1);
    const x = k.get(-2) as Uint8Array | undefined;
    const y = k.get(-3) as Uint8Array | undefined;
    if (kty === 2 && crv === 1 && x?.length === 32 && y?.length === 32) return Buffer.concat([Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex"), Buffer.from([4]), x, y]).toString("base64");
    if (kty === 1 && crv === 6 && x?.length === 32) return Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), x]).toString("base64");
    return null;
  } catch {
    return null;
  }
}

const PUBLIC = new Set(["/admin/api/login/options", "/admin/api/login/finish", "/admin/api/enroll/options", "/admin/api/enroll/finish", "/admin/api/recover", "/admin/api/me", "/admin/api/logout"]);
const RECOVERY = new Set(["/admin/api/security", "/admin/api/security/passkeys/options", "/admin/api/security/passkeys/finish"]);

/** a****@example.com: enough to recognise, not enough to collect. */
const maskEmail = (e: string) => {
  const [u = "", d = ""] = e.split("@");
  return `${u.slice(0, 1)}${"*".repeat(Math.max(1, Math.min(6, u.length - 1)))}@${d}`;
};

/** A change that needs a fresh passkey touch it didn't have. */
class Denied extends Error {}

const COOKIE = (secure: boolean) => (secure ? "__Host-recievr_owner" : "recievr_owner");

const STATUS: Record<string, number> = { UNAUTHORIZED: 401, NOT_FOUND: 404, INVALID_REQUEST: 400, RATE_LIMITED: 429, QUOTE_REFUSED: 409, SESSION_CLOSED: 409, BUSY: 409, FORBIDDEN: 403 };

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
    restrictedKeys: (m.restrictedKeys ?? []).map((k) => ({ keyId: k.keyId, label: k.label, scopes: k.scopes, createdAt: k.createdAt, revoked: !!k.revokedAt })),
    referredBy: m.referredBy ?? null,
    webhookSecrets: m.webhookSecrets.length,
    settlement: { chain: m.settlement.chain, chainName: CHAINS[m.settlement.chain].name, symbol: symbolOf(m.settlement.chain, m.settlement.token), address: m.settlement.address, usableFrom: settlementUnlocksAt(m.settlement).toISOString() },
    freshAddresses: !!m.settlementXpub,
    paused: !!m.pausedAt,
    receiptInvite: m.receiptInvite !== false,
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
    byCard: !!s.card?.paid,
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
    logger: deps.logger ? { ...safeRequestLog, redact: ["req.headers.cookie", "res.headers['set-cookie']"] } : false,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
  });
  const origin = deps.auth.rp.origin;
  const secure = origin.startsWith("https://");
  const cookieName = COOKIE(secure);

  const tokenOf = (req: FastifyRequest): string | undefined => {
    for (const part of (req.headers.cookie ?? "").split(";")) {
      const [k, ...v] = part.trim().split("=");
      if (k === cookieName) return v.join("=");
    }
    return undefined;
  };
  const setCookie = (reply: FastifyReply, value: string, maxAge: number) =>
    reply.header("set-cookie", `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? "; Secure" : ""}`);

  app.addHook("onRequest", async (req, reply) => {
    if (deps.allowIps?.length && !deps.allowIps.includes(req.ip)) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "not from here" } });
    if (!req.url.startsWith("/admin/api/")) return;
    // Changes must come from the dashboard itself: its exact origin, with its header.
    if (req.method !== "GET" && (req.headers["x-recievr-admin"] !== "1" || req.headers.origin !== origin)) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "refused" } });
    const path = req.url.split("?")[0] as string;
    if (PUBLIC.has(path)) return;
    const s = deps.auth.session(tokenOf(req), req.headers["x-recievr-away"] === undefined);
    // An owner removed on the server is out on their next request.
    if (!s || !(await deps.owner.byId(s.ownerId))) return reply.code(401).send({ error: { code: "UNAUTHORIZED", message: "Sign in again." } });
    // A recovery session can only add a passkey.
    if (s.kind === "recovery" && !RECOVERY.has(path)) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "Add a passkey first, then sign in with it." } });
  });

  app.addHook("onSend", async (req, reply, payload) => {
    for (const [k, v] of Object.entries(HEADERS)) if (!(k === "content-security-policy" && reply.getHeader(k)) && !(k === "cache-control" && reply.getHeader(k))) reply.header(k, v);
    return payload;
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof Denied) return reply.code(403).send({ error: { code: "STEP_UP_REQUIRED", message: err.message } });
    const no = holdProblem(err);
    if (no) return reply.code(no.status).send(no.body);
    if (err instanceof LocalError) return reply.code(err.code === "NOT_FOUND" ? 404 : err.code === "INVALID" ? 400 : 409).send({ error: { code: err.code, message: err.message } });
    if (err instanceof EngineError) return reply.code(STATUS[err.code] ?? 400).send({ error: { code: err.code, message: err.message } });
    const e = err as { validation?: unknown; statusCode?: number };
    if (e.validation || (e.statusCode && e.statusCode < 500)) return reply.code(400).send({ error: { code: "INVALID_REQUEST", message: "Check the form and try again." } });
    app.log.error(err);
    return reply.code(500).send({ error: { code: "INTERNAL", message: "Something went wrong." } });
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: { code: "NOT_FOUND", message: "not found" } }));

  const obj = (props: Record<string, unknown>, required: string[] = []) => ({ type: "object", additionalProperties: false, properties: props, required });
  const PROOF = { type: "string", minLength: 16, maxLength: 64 };
  const ID = { type: "string", pattern: "^[A-Za-z0-9_-]{6,64}$" };
  const idParams = { params: obj({ id: ID }, ["id"]) };

  /** Changes to keys, money or where money goes need a fresh passkey touch. */
  const stepUp = async (req: FastifyRequest) => {
    if (!deps.auth.useProof(tokenOf(req), (req.body as { proof?: unknown } | undefined)?.proof)) throw new Denied("Confirm with your passkey first.");
  };
  /** Puts a business's level on every one of its projects. */
  const syncLimits = async (org: Org) => {
    const limits = levelLimits(org);
    if (limits && org.projects.length) await deps.engine.setBusinessLimits(org.projects, limits);
  };
  const audit = (req: FastifyRequest, action: string, project?: string, detail?: string) => {
    const by = deps.auth.session(tokenOf(req), req.headers["x-recievr-away"] === undefined)?.email;
    return deps.owner.audit({ at: new Date().toISOString(), action, ip: req.ip, ...(by ? { by } : {}), ...(project ? { project } : {}), ...(detail ? { detail } : {}) });
  };

  /* ----- sign-in: passkey only ----- */
  const CRED = { type: "object", maxProperties: 12 }; // checked in full by the passkey verifier
  const refuse = (reply: FastifyReply, r: Refused, status = 401) => {
    if (r.retryAfterMs) reply.header("retry-after", Math.ceil(r.retryAfterMs / 1000));
    return reply.code(r.retryAfterMs ? 429 : status).send({ error: { code: r.retryAfterMs ? "RATE_LIMITED" : "UNAUTHORIZED", message: r.refused } });
  };
  const isRefused = <T extends object>(r: T | Refused): r is Refused => "refused" in r;

  app.post("/admin/api/login/options", { schema: { body: obj({ email: { type: "string", maxLength: 254 } }, ["email"]) } }, async (req, reply) => {
    const r = await deps.auth.loginOptions(req.ip, (req.body as { email: string }).email);
    return isRefused(r) ? refuse(reply, r) : r;
  });
  app.post("/admin/api/login/finish", { schema: { body: obj({ flow: { type: "string", maxLength: 64 }, response: CRED }, ["flow", "response"]) } }, async (req, reply) => {
    const b = req.body as { flow: string; response: AuthenticationResponseJSON };
    const r = await deps.auth.loginFinish(req.ip, b.flow, b.response);
    if (isRefused(r)) {
      await audit(req, "sign-in refused");
      return refuse(reply, r);
    }
    await deps.owner.audit({ at: new Date().toISOString(), action: "signed in", by: r.owner.email, ip: req.ip });
    setCookie(reply, r.token, 12 * 3600);
    return { ok: true };
  });

  app.post("/admin/api/enroll/options", { schema: { body: obj({ token: { type: "string", maxLength: 64 } }, ["token"]) } }, async (req, reply) => {
    const r = await deps.auth.enrollOptions(req.ip, (req.body as { token: string }).token);
    return isRefused(r) ? refuse(reply, r, 410) : r;
  });
  app.post("/admin/api/enroll/finish", { schema: { body: obj({ flow: { type: "string", maxLength: 64 }, response: CRED, name: { type: "string", maxLength: 40 } }, ["flow", "response"]) } }, async (req, reply) => {
    const b = req.body as { flow: string; response: RegistrationResponseJSON; name?: string };
    const r = await deps.auth.enrollFinish(req.ip, b.flow, b.response, b.name ?? "");
    if (isRefused(r)) return refuse(reply, r, 400);
    await deps.owner.audit({ at: new Date().toISOString(), action: "first passkey added", by: r.owner.email, ip: req.ip });
    setCookie(reply, r.token, 12 * 3600);
    return { ok: true };
  });

  app.post("/admin/api/recover", { schema: { body: obj({ email: { type: "string", maxLength: 254 }, code: { type: "string", maxLength: 6 }, recoveryCode: { type: "string", maxLength: 40 } }, ["email", "code", "recoveryCode"]) } }, async (req, reply) => {
    const b = req.body as { email: string; code: string; recoveryCode: string };
    const r = await deps.auth.recover(req.ip, b.email, b.code, b.recoveryCode);
    if (isRefused(r)) {
      await audit(req, "recovery refused");
      return refuse(reply, r);
    }
    await deps.owner.audit({ at: new Date().toISOString(), action: "recovery used", by: r.owner.email, ip: req.ip });
    setCookie(reply, r.token, 15 * 60);
    return { ok: true };
  });

  app.post("/admin/api/logout", async (req, reply) => {
    deps.auth.signOut(tokenOf(req));
    setCookie(reply, "", 0);
    return { ok: true };
  });
  app.get("/admin/api/me", async (req) => {
    const s = deps.auth.session(tokenOf(req), req.headers["x-recievr-away"] === undefined);
    return s ? { signedIn: true, mode: s.kind, email: s.email, ...(deps.sandbox ? { testServer: true } : {}), ...(deps.local || deps.hold ? { disputes: true } : {}), ...(deps.partners ? { partners: true } : {}) } : { signedIn: false };
  });

  /* ----- a fresh passkey touch, for one sensitive change ----- */
  app.post("/admin/api/step-up/options", async (req, reply) => {
    const r = await deps.auth.stepUpOptions(tokenOf(req));
    return isRefused(r) ? refuse(reply, r) : r;
  });
  app.post("/admin/api/step-up/finish", { schema: { body: obj({ flow: { type: "string", maxLength: 64 }, response: CRED }, ["flow", "response"]) } }, async (req, reply) => {
    const b = req.body as { flow: string; response: AuthenticationResponseJSON };
    const r = await deps.auth.stepUpFinish(tokenOf(req), b.flow, b.response);
    return isRefused(r) ? refuse(reply, r, 403) : r;
  });

  /* ----- your sign-in settings ----- */
  app.get("/admin/api/security", async (req) => {
    const s = deps.auth.session(tokenOf(req), req.headers["x-recievr-away"] === undefined) as OwnerSession;
    const o = await deps.owner.byId(s.ownerId);
    if (!o) throw new EngineError("UNAUTHORIZED", "Sign in again.");
    const others = (await deps.owner.list()).filter((x) => x.id !== o.id).map((x) => maskEmail(x.email));
    return {
      email: o.email,
      recoveryEmail: o.recoveryEmail,
      passkeys: o.passkeys.map((p) => {
        const spki = passkeySpki(p.publicKey);
        // What to put in the signer's approvers list so this passkey can approve held payouts.
        const approver = spki && deps.approverSite ? { name: o.email.split("@")[0], credentialId: p.id, publicKey: spki, rpId: deps.approverSite.rpId, origin: deps.approverSite.origin } : null;
        return { id: p.id, name: p.name, createdAt: p.createdAt, lastUsedAt: p.lastUsedAt, synced: p.backedUp, approver };
      }),
      recoveryCodesLeft: o.recoveryCodes.length,
      otherOwners: others,
      alerts: deps.alertsOn ?? false,
    };
  });
  app.post("/admin/api/security/passkeys/options", { schema: { body: obj({ proof: PROOF }) } }, async (req, reply) => {
    const r = await deps.auth.addPasskeyOptions(tokenOf(req), (req.body as { proof?: string }).proof);
    return isRefused(r) ? refuse(reply, r, 403) : r;
  });
  app.post("/admin/api/security/passkeys/finish", { schema: { body: obj({ flow: { type: "string", maxLength: 64 }, response: CRED, name: { type: "string", maxLength: 40 } }, ["flow", "response"]) } }, async (req, reply) => {
    const b = req.body as { flow: string; response: RegistrationResponseJSON; name?: string };
    const r = await deps.auth.addPasskeyFinish(req.ip, tokenOf(req), b.flow, b.response, b.name ?? "");
    if (isRefused(r)) return refuse(reply, r, 400);
    await audit(req, "passkey added", undefined, r.passkey.name);
    if (r.endedRecovery) setCookie(reply, "", 0);
    return { ok: true, signInAgain: r.endedRecovery };
  });
  app.post("/admin/api/security/passkeys/:pk/remove", { schema: { params: obj({ pk: { type: "string", pattern: "^[A-Za-z0-9_-]{8,400}$" } }, ["pk"]), body: obj({ proof: PROOF }, ["proof"]) } }, async (req, reply) => {
    const r = await deps.auth.removePasskey(tokenOf(req), (req.body as { proof: string }).proof, (req.params as { pk: string }).pk);
    if (isRefused(r)) return refuse(reply, r, 403);
    await audit(req, "passkey removed");
    return r;
  });
  app.post("/admin/api/security/recovery-email", { schema: { body: obj({ email: { type: ["string", "null"], maxLength: 254 }, proof: PROOF, code: { type: "string", maxLength: 6 } }, ["email"]) } }, async (req, reply) => {
    const b = req.body as { email: string | null; proof?: string; code?: string };
    if ((b.proof === undefined) === (b.code === undefined)) return refuse(reply, { refused: "Confirm with your passkey or an authenticator code." }, 403);
    const r = await deps.auth.setRecoveryEmail(tokenOf(req), b.proof !== undefined ? { proof: b.proof } : { code: b.code }, b.email);
    if (isRefused(r)) return refuse(reply, r, 403);
    await audit(req, "recovery address changed", undefined, b.email ?? "removed");
    return r;
  });
  app.post("/admin/api/security/recovery-codes", { schema: { body: obj({ proof: PROOF }, ["proof"]) } }, async (req, reply) => {
    const r = await deps.auth.newRecoveryCodes(tokenOf(req), (req.body as { proof: string }).proof);
    if (isRefused(r)) return refuse(reply, r, 403);
    await audit(req, "new recovery codes made");
    return r;
  });

  /* ----- overview ----- */
  app.get("/admin/api/overview", async () => {
    const now = Date.now();
    const projects = await deps.engine.merchants();
    let payments24h = 0;
    let settled7dCents = 0;
    let open = 0;
    const attention: { project: string; projectName: string; kind: string; id: string; note: string; at: string }[] = [];
    // The general checks, as counts, so an owner can see at a glance what's waiting.
    const checks = { held: 0, failed: 0, unconfirmed: 0, payoutsWaiting: 0, webhooksFailing: 0, reports: 0, ...(deps.local || deps.hold ? { disputes: 0 } : {}), pausedProjects: projects.filter((m) => m.pausedAt).length };
    const daily = new Map<string, number>();
    const ratings: number[] = [];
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
        if (s.feedback && age < 30 * 86_400_000) ratings.push(s.feedback.rating);
        if (s.state === "held") checks.held++;
        if (s.state === "failed") checks.failed++;
        // Seen on the network but still not confirmed a day later: on Bitcoin, sent with too low a fee or about to be
        // replaced. It never counts as paid; a person tells the shop and the customer.
        if (s.state === "confirming" && age > 86_400_000) {
          checks.unconfirmed++;
          attention.push({ project: m.id, projectName: m.name, kind: "payment", id: s.id, note: "Payment seen but not confirmed after a day", at: s.createdAt.toISOString() });
        }
        if (s.state === "held") attention.push({ project: m.id, projectName: m.name, kind: "payment", id: s.id, note: "Payment held for review: funds came from a flagged address", at: s.createdAt.toISOString() });
        if (s.state === "failed") attention.push({ project: m.id, projectName: m.name, kind: "payment", id: s.id, note: "Conversion or forwarding couldn't complete", at: s.createdAt.toISOString() });
      }
      const money = await deps.payouts.overviewFor(m.id);
      checks.payoutsWaiting += money.payouts.filter((p) => p.status === "pending_approval").length;
      for (const p of money.payouts) if (p.status === "pending_approval") attention.push({ project: m.id, projectName: m.name, kind: "payout", id: p.id, note: `Payout of ${(p.amountCents / 100).toFixed(2)} waiting for approval`, at: p.createdAt.toISOString() });
      const failing = (await deps.engine.webhookDeliveries(m.id)).filter((o) => o.status === "dead" || (o.status === "pending" && o.attempts >= 3));
      if (failing.length) checks.webhooksFailing++;
      if (failing.length) attention.push({ project: m.id, projectName: m.name, kind: "webhook", id: failing[0]!.id, note: `${failing.length} webhook ${failing.length === 1 ? "delivery is" : "deliveries are"} failing`, at: new Date((failing[0]!.event.created ?? 0) * 1000).toISOString() });
    }
    const reports = await deps.engine.openReports(200);
    checks.reports = reports.length;
    if (deps.local) {
      const open = await deps.local.disputes();
      checks.disputes = open.length;
      if (open.length) attention.push({ project: "", projectName: "Local payments", kind: "dispute", id: open[0]!.order.id, note: `${open.length} local ${open.length === 1 ? "payment needs" : "payments need"} a decision`, at: open[0]!.order.createdAt.toISOString() });
    }
    const held = (await deps.hold?.disputes()) ?? [];
    if (deps.hold) checks.disputes = (checks.disputes ?? 0) + held.length;
    if (held.length) attention.push({ project: "", projectName: "Protected payments", kind: "dispute", id: held[0]!.hold.id, note: `${held.length} protected ${held.length === 1 ? "payment needs" : "payments need"} a decision`, at: new Date((held[0]!.hold.disputedAt ?? 0) * 1000).toISOString() });
    if (reports.length) attention.push({ project: reports[0]!.session.merchantId, projectName: reports[0]!.merchantName, kind: "report", id: reports[0]!.report.id, note: `${reports.length} customer ${reports.length === 1 ? "report needs" : "reports need"} a person`, at: new Date(reports[0]!.report.at).toISOString() });
    // Satisfaction over the last 30 days: the share of 4 and 5 ratings, and how many answered.
    const satisfaction = ratings.length ? { score: Math.round((ratings.filter((r) => r >= 4).length / ratings.length) * 100), average: Math.round((ratings.reduce((a, b) => a + b, 0) / ratings.length) * 10) / 10, answers: ratings.length } : null;
    // Businesses and people live on the live server only.
    const people = deps.accounts ? await deps.accounts.stats(now) : null;
    if (people?.reviewsWaiting) attention.push({ project: "", projectName: "Businesses", kind: "review", id: "reviews", note: `${people.reviewsWaiting} business ${people.reviewsWaiting === 1 ? "review is" : "reviews are"} waiting for a decision`, at: new Date(now).toISOString() });
    return { projects: projects.length, paused: checks.pausedProjects, payments24h, settled7dCents, open, attention, satisfaction, checks, people, daily: [...daily].map(([day, cents]) => ({ day, cents })) };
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
            singleAddress: { type: "boolean" },
            proof: PROOF,
          },
          ["name", "domain", "webhookUrl", "allowedOrigins", "chain", "symbol", "address", "proof"],
        ),
      },
    },
    async (req, reply) => {
      await stepUp(req);
      const b = req.body as { name: string; domain: string; webhookUrl: string; allowedOrigins: string[]; chain: ChainId; symbol: string; address: string; settlementXpub?: string; singleAddress?: boolean };
      const r = await deps.engine.registerMerchant({ name: b.name, domain: b.domain, webhookUrl: b.webhookUrl, allowedOrigins: b.allowedOrigins, settlement: { chain: b.chain, symbol: b.symbol, address: b.address }, ...(b.settlementXpub ? { settlementXpub: b.settlementXpub } : {}), ...(b.singleAddress ? { singleAddress: true } : {}) });
      await audit(req, "project added", r.merchant.id, `${r.merchant.name}; settles ${b.symbol} on ${b.chain} to ${r.merchant.settlement.address}`);
      return reply.code(201).send({ project: projectView(r.merchant), apiKey: r.apiKey, webhookSecret: r.webhookSecret });
    },
  );

  /* ----- businesses waiting to take live payments ----- */

  app.get("/admin/api/reviews", async () => {
    if (!deps.accounts) return { on: false, reviews: [] };
    const list = await deps.accounts.reviews();
    const order = { submitted: 0, declined: 1, approved: 2, draft: 3 } as const;
    return {
      on: true,
      reviews: list
        .map(({ org, owners }) => ({ id: org.id, name: org.name, owners, projects: org.projects.length, createdAt: org.createdAt, ...org.review, level: org.level ?? null, raise: org.raise ?? null }))
        .sort((a, b) => order[a.status ?? "draft"] - order[b.status ?? "draft"] || String(b.submittedAt).localeCompare(String(a.submittedAt))),
    };
  });

  app.post("/admin/api/reviews/:id/decide", { schema: { ...idParams, body: obj({ approve: { type: "boolean" }, note: { type: "string", maxLength: 600 }, proof: PROOF }, ["approve", "proof"]) } }, async (req, reply) => {
    await stepUp(req);
    if (!deps.accounts) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Business reviews run on the live server." } });
    const id = (req.params as { id: string }).id;
    const b = req.body as { approve: boolean; note?: string };
    const by = deps.auth.session(tokenOf(req), req.headers["x-recievr-away"] === undefined)?.email ?? "owner";
    const r = await deps.accounts.decide(id, b.approve, b.note ?? null, by, req.ip);
    if ("refused" in r) return reply.code(r.status).send({ error: { code: r.code, message: r.refused } });
    const org = await deps.accounts.store.org(id);
    if (org) await syncLimits(org);
    await audit(req, b.approve ? "business approved for live payments" : "business declined", undefined, `${id}${b.note ? `: ${b.note}` : ""}`);
    return { review: r.review };
  });

  /* ----- finding and managing businesses and people ----- */
  app.get("/admin/api/directory", { schema: { querystring: obj({ q: { type: "string", maxLength: 200 } }) } }, async (req, reply) => {
    if (!deps.accounts) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Businesses are kept on the live server." } });
    const q = (req.query as { q?: string }).q ?? "";
    const found = await deps.accounts.directory(q);
    const paused = new Set((await deps.engine.merchants()).filter((m) => m.pausedAt).map((m) => m.id));
    return {
      results: found.map(({ org, people }) => ({
        id: org.id,
        name: org.name,
        legalName: org.review?.business?.legalName ?? null,
        country: org.review?.business?.country ?? null,
        status: org.review?.status ?? null,
        level: org.level?.tier ?? null,
        projects: org.projects.length,
        paused: org.projects.length > 0 && org.projects.every((id) => paused.has(id)),
        createdAt: org.createdAt,
        people,
      })),
    };
  });

  app.post("/admin/api/people/:id/suspend", { schema: { ...idParams, body: obj({ suspend: { type: "boolean" }, reason: { type: "string", maxLength: 300 }, proof: PROOF }, ["suspend", "proof"]) } }, async (req, reply) => {
    await stepUp(req);
    if (!deps.accounts) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "People are kept on the live server." } });
    const b = req.body as { suspend: boolean; reason?: string };
    const by = deps.auth.session(tokenOf(req), req.headers["x-recievr-away"] === undefined)?.email ?? "owner";
    const r = await deps.accounts.setSuspended((req.params as { id: string }).id, b.suspend, b.reason ?? null, by, req.ip);
    if ("refused" in r) return reply.code(r.status).send({ error: { code: r.code, message: r.refused } });
    await audit(req, b.suspend ? "person paused" : "person unpaused", undefined, `${r.account.email}${b.reason ? `: ${b.reason}` : ""}`);
    return { suspended: !!r.account.suspended };
  });

  app.post("/admin/api/orgs/:id/pause", { schema: { ...idParams, body: obj({ paused: { type: "boolean" }, proof: PROOF }, ["paused", "proof"]) } }, async (req, reply) => {
    await stepUp(req);
    if (!deps.accounts) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Businesses are kept on the live server." } });
    const org = await deps.accounts.store.org((req.params as { id: string }).id);
    if (!org) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "No such business." } });
    const paused = (req.body as { paused: boolean }).paused;
    for (const id of org.projects) await deps.engine.setPaused(id, paused);
    await audit(req, paused ? "business paused" : "business unpaused", undefined, `${org.name} (${org.id}), ${org.projects.length} projects`);
    return { paused };
  });

  app.post(
    "/admin/api/reviews/:id/level",
    { schema: { ...idParams, body: obj({ tier: { type: "string", enum: ["starter", "basic", "verified", "enhanced"] }, perCheckoutCents: { type: "integer", minimum: 100 }, monthlyCents: { type: "integer", minimum: 100 }, proof: PROOF }, ["tier", "proof"]) } },
    async (req, reply) => {
      await stepUp(req);
      if (!deps.accounts) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Business levels are set on the live server." } });
      const id = (req.params as { id: string }).id;
      const b = req.body as { tier: "starter" | "basic" | "verified" | "enhanced"; perCheckoutCents?: number; monthlyCents?: number };
      const by = deps.auth.session(tokenOf(req), req.headers["x-recievr-away"] === undefined)?.email ?? "owner";
      const r = await deps.accounts.setLevel(id, b.tier, { ...(b.perCheckoutCents !== undefined ? { perCheckoutCents: b.perCheckoutCents } : {}), ...(b.monthlyCents !== undefined ? { monthlyCents: b.monthlyCents } : {}) }, by, req.ip);
      if ("refused" in r) return reply.code(r.status).send({ error: { code: r.code, message: r.refused } });
      await syncLimits(r.org);
      await audit(req, `business level set to ${b.tier}`, undefined, id);
      return { level: r.org.level };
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

  app.post("/admin/api/projects/:id/update", { schema: { ...idParams, body: obj({ name: { type: "string", maxLength: 80 }, webhookUrl: { type: "string", maxLength: 2048 }, allowedOrigins: { type: "array", maxItems: 10, items: { type: "string", maxLength: 255 } }, receiptInvite: { type: "boolean" }, proof: PROOF }, ["proof"]) } }, async (req) => {
    await stepUp(req);
    const id = (req.params as { id: string }).id;
    const { proof: _p, ...changes } = req.body as { name?: string; webhookUrl?: string; allowedOrigins?: string[]; receiptInvite?: boolean; proof: string };
    const m = await deps.engine.updateMerchant(id, changes);
    await audit(req, "project updated", id, Object.keys(changes).join(", "));
    return projectView(m);
  });

  app.post("/admin/api/projects/:id/settlement", { schema: { ...idParams, body: obj({ address: { type: "string", maxLength: 100 }, proof: PROOF }, ["address", "proof"]) } }, async (req) => {
    await stepUp(req);
    const id = (req.params as { id: string }).id;
    const m = await deps.engine.changeSettlement(id, (req.body as { address: string }).address);
    await audit(req, "settlement address changed", id, `${m.settlement.address}; used from ${settlementUnlocksAt(m.settlement).toISOString()}`);
    return projectView(m);
  });

  app.get("/admin/api/projects/:id/referrals", { schema: idParams }, async (req) => {
    return deps.engine.referralReport((req.params as { id: string }).id);
  });

  app.post("/admin/api/projects/:id/restricted-keys", { schema: { ...idParams, body: obj({ label: { type: "string", minLength: 1, maxLength: 60 }, scopes: { type: "array", minItems: 1, maxItems: 4, items: { type: "string", enum: [...API_SCOPES] } }, proof: PROOF }, ["label", "scopes", "proof"]) } }, async (req) => {
    await stepUp(req);
    const id = (req.params as { id: string }).id;
    const b = req.body as { label: string; scopes: ApiScope[] };
    const k = await deps.engine.issueRestrictedKey(id, b);
    await audit(req, "restricted key created", id, `${k.key_id} (${k.scopes.join(", ")})`);
    return k;
  });

  app.post("/admin/api/projects/:id/restricted-keys/:keyId/revoke", { schema: { params: obj({ id: ID, keyId: { type: "string", pattern: "^[A-Za-z0-9]{12}$" } }, ["id", "keyId"]), body: obj({ proof: PROOF }, ["proof"]) } }, async (req) => {
    await stepUp(req);
    const { id, keyId } = req.params as { id: string; keyId: string };
    await deps.engine.revokeRestrictedKey(id, keyId);
    await audit(req, "restricted key revoked", id, keyId);
    return { revoked: keyId };
  });

  app.post("/admin/api/projects/:id/rotate-key", { schema: { ...idParams, body: obj({ proof: PROOF }, ["proof"]) } }, async (req) => {
    await stepUp(req);
    const id = (req.params as { id: string }).id;
    const apiKey = await deps.engine.rotateApiKey(id);
    await audit(req, "API key replaced", id);
    return { apiKey };
  });

  app.post("/admin/api/projects/:id/rotate-webhook-secret", { schema: { ...idParams, body: obj({ proof: PROOF }, ["proof"]) } }, async (req) => {
    await stepUp(req);
    const id = (req.params as { id: string }).id;
    const webhookSecret = await deps.engine.rotateWebhookSecret(id);
    await audit(req, "webhook secret replaced", id);
    return { webhookSecret };
  });

  app.post("/admin/api/projects/:id/approval-key", { schema: { ...idParams, body: obj({ proof: PROOF }, ["proof"]) } }, async (req) => {
    await stepUp(req);
    const id = (req.params as { id: string }).id;
    await deps.engine.merchant(id);
    const approvalKey = await deps.payouts.issueApprovalKeyFor(id);
    await audit(req, "payout approval key issued", id);
    return { approvalKey };
  });

  app.post("/admin/api/projects/:id/pause", { schema: { ...idParams, body: obj({ paused: { type: "boolean" }, proof: PROOF }, ["paused", "proof"]) } }, async (req) => {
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

  app.post("/admin/api/projects/:id/payouts/:payout/cancel", { schema: { params: obj({ id: ID, payout: ID }, ["id", "payout"]), body: obj({ proof: PROOF }, ["proof"]) } }, async (req) => {
    await stepUp(req);
    const { id, payout } = req.params as { id: string; payout: string };
    const p = await deps.payouts.cancelFor(id, payout);
    await audit(req, "payout cancelled", id, payout);
    return json({ id: p.id, status: p.status });
  });

  app.get("/admin/api/activity", async () => deps.owner.recentAudit(200));

  /* ----- the outflow pause: one owner stops money going out, two lift it ----- */
  if (deps.outflows) {
    const outflows = deps.outflows;
    app.get("/admin/api/outflows", async () => {
      const s = await outflows.state();
      return { paused: s.paused, reason: s.reason, since: s.since || null, by: s.by || null, waitingOn: s.votes.map((v) => v.owner) };
    });
    app.post("/admin/api/outflows/pause", { schema: { body: obj({ reason: { type: "string", minLength: 3, maxLength: 300 }, proof: PROOF }, ["reason", "proof"]) } }, async (req) => {
      await stepUp(req);
      const by = deps.auth.session(tokenOf(req), req.headers["x-recievr-away"] === undefined)?.email ?? "an owner";
      const s = await outflows.pause((req.body as { reason: string }).reason, by);
      await audit(req, "money going out paused", undefined, s.reason);
      return { paused: true };
    });
    app.post("/admin/api/outflows/resume", { schema: { body: obj({ proof: PROOF }, ["proof"]) } }, async (req) => {
      await stepUp(req);
      const by = deps.auth.session(tokenOf(req), req.headers["x-recievr-away"] === undefined)?.email;
      if (!by) throw new Denied("Sign in again.");
      const r = await outflows.voteResume(by);
      await audit(req, r.resumed ? "money going out resumed" : "asked to resume money going out");
      return r.resumed ? { paused: false } : { paused: true, message: "Another owner needs to confirm within the hour." };
    });
  }
  if (deps.revenue) {
    const revenue = deps.revenue;
    app.get("/admin/api/revenue", async () => {
      const r = await revenue.report(new Date(Date.now() - 30 * 86_400_000));
      const fmt = RevenueService.amount;
      return {
        payments: r.payments,
        totals: r.totals.map((t) => ({ chain: CHAINS[t.chain].name, symbol: t.symbol, inTreasury: fmt(t.inTreasury, t.decimals), waiting: fmt(t.heldInWallets, t.decimals), moving: fmt(t.moving, t.decimals) })),
      };
    });
  }
  if (deps.reconciler) {
    const reconciler = deps.reconciler;
    app.get("/admin/api/reconciliation", async () => reconciler.latest() ?? { at: null });
    app.post("/admin/api/reconciliation/run", async (req) => {
      const r = await reconciler.run();
      await audit(req, "reconciliation run", undefined, r.ok ? "no differences" : `${r.problems.length} differences`);
      return r;
    });
  }

  /* ----- customer reports a person has to look at ----- */
  app.get("/admin/api/reports", async () => {
    const open = await deps.engine.openReports(200);
    return open.map(({ session: s, merchantName, report: r }) => ({
      id: r.id,
      session: s.id,
      project: s.merchantId,
      projectName: merchantName,
      reference: s.reference,
      amountCents: s.amountCents,
      state: s.state,
      at: new Date(r.at).toISOString(),
      category: r.category,
      outcome: r.outcome,
      txHash: r.txHash ?? null,
      chain: r.chain ?? null,
      chainName: r.chain ? CHAINS[r.chain].name : null,
      message: r.message ?? null,
      contact: r.contact ?? null,
      paidWith: s.quote ? { chainName: CHAINS[s.quote.token.chain].name, symbol: s.quote.token.symbol, mode: s.quote.mode } : null,
      depositAddress: s.quote?.depositAddress ?? null,
      deposits: s.deposits.map((d) => ({ txHash: d.txHash, amount: d.amount.toString(), depth: d.depth, succeeded: d.succeeded })),
      earlier: (s.reports ?? []).filter((x) => x.id !== r.id).map((x) => ({ at: new Date(x.at).toISOString(), outcome: x.outcome, resolved: x.resolved?.note ?? null })),
    }));
  });
  app.post(
    "/admin/api/reports/:session/:report/resolve",
    { schema: { params: obj({ session: ID, report: ID }, ["session", "report"]), body: obj({ note: { type: "string", minLength: 3, maxLength: 600 } }, ["note"]) } },
    async (req) => {
      const { session, report } = req.params as { session: string; report: string };
      const who = deps.auth.session(tokenOf(req), req.headers["x-recievr-away"] === undefined)?.email ?? "owner";
      await deps.engine.resolveReport(session, report, who, (req.body as { note: string }).note);
      await audit(req, "customer report closed", undefined, `${report}: ${(req.body as { note: string }).note}`);
      return { ok: true };
    },
  );

  /* ----- payment partners ----- */
  if (deps.partners) {
    const partners = deps.partners;
    app.get("/admin/api/partners", async () => json({ partners: await partners.list(), countries: partners.countries() }));
    const words = (max: number) => ({ type: "string", minLength: 1, maxLength: max });
    const LIMIT = { type: "integer", minimum: 100, maximum: 10_000_000 };
    app.post(
      "/admin/api/partners",
      { schema: { body: obj({ name: words(100), country: { type: "string", pattern: "^[A-Z]{2}$" }, wallet: words(64), accounts: { type: "array", minItems: 1, maxItems: 5, items: obj({ method: words(40), bank: words(80), number: words(80), holder: words(100) }, ["method", "bank", "number", "holder"]) }, limitCents: LIMIT, checked: { const: true }, proof: PROOF }, ["name", "country", "wallet", "accounts", "checked", "proof"]) } },
      async (req, reply) => {
        await stepUp(req);
        const { proof: _p, checked: _c, ...b } = req.body as NewPartner & { proof: string; checked: true };
        const r = await partners.add(b);
        await audit(req, "payment partner added, identity checked", undefined, `${r.partner.name} (${r.partner.id}), ${b.country}`);
        return reply.code(201).send({ id: r.partner.id, key: r.key });
      },
    );
    app.post("/admin/api/partners/:id/change", { schema: { ...idParams, body: obj({ status: { type: "string", enum: ["active", "paused", "removed"] }, limitCents: { anyOf: [LIMIT, { type: "null" }] }, proof: PROOF }, ["proof"]) } }, async (req) => {
      await stepUp(req);
      const id = (req.params as { id: string }).id;
      const { proof: _p, ...b } = req.body as { status?: "active" | "paused" | "removed"; limitCents?: number | null; proof: string };
      await partners.set(id, b);
      await audit(req, b.status ? `payment partner ${b.status === "active" ? "resumed" : b.status}` : "payment partner limit changed", undefined, `${id}${b.limitCents === undefined ? "" : `: ${b.limitCents === null ? "no limit of its own" : `$${(b.limitCents / 100).toFixed(2)}`}`}`);
      return { ok: true };
    });
    app.post("/admin/api/partners/:id/key", { schema: { ...idParams, body: obj({ proof: PROOF }, ["proof"]) } }, async (req) => {
      await stepUp(req);
      const id = (req.params as { id: string }).id;
      const key = await partners.newKey(id);
      await audit(req, "payment partner given a new key", undefined, id);
      return { key };
    });
  }

  /* ----- local payments a person has to settle ----- */
  if (deps.local) {
    const local = deps.local;
    app.get("/admin/api/disputes", async () => {
      const shops = new Map((await deps.engine.merchants()).map((m) => [m.id, m.name]));
      return Promise.all(
        (await local.disputes()).map(async ({ order: o, partner: p, ...d }) => {
          const s = await deps.engine.sessionForOwner(o.checkoutId);
          return json({
            ...d,
            id: o.id,
            kind: o.stage === "sendback" ? "other_account" : o.notice ? "unclear" : "unconfirmed",
            why: o.why ?? null,
            openedAt: o.createdAt,
            shop: s ? { id: s.merchantId, name: shops.get(s.merchantId) ?? "", reference: s.reference } : null,
            buyer: o.buyer.name,
            currency: o.currency,
            amount: o.localAmount,
            code: o.code,
            account: o.account,
            claimedAt: o.claimedAt ?? null,
            arrived: o.notice ? { amount: o.notice.amount, currency: o.notice.currency, sender: o.notice.sender, text: o.notice.text, at: o.notice.at, source: o.notice.source } : null,
            partner: p ? { name: p.name, done: p.done, missed: p.missed, lost: p.lost, status: p.status } : null,
            decision: o.decision ?? null,
            history: o.history,
          });
        }),
      );
    });
    app.post("/admin/api/disputes/:id/decide", { schema: { ...idParams, body: obj({ to: { type: "string", enum: ["shop", "partner", "confirm"] }, why: { type: "string", minLength: 10, maxLength: 600 }, proof: PROOF }, ["to", "why", "proof"]) } }, async (req) => {
      await stepUp(req);
      const id = (req.params as { id: string }).id;
      const b = req.body as { to: "shop" | "partner" | "confirm"; why: string };
      const by = deps.auth.session(tokenOf(req), req.headers["x-recievr-away"] === undefined)?.email ?? "owner";
      if (b.to === "confirm") await local.askToConfirm(id, by, b.why);
      else await local.decide(id, b.to, by, b.why);
      await audit(req, b.to === "confirm" ? "partner asked to confirm a local payment" : `local payment decided: ${b.to === "shop" ? "pay the shop" : "return to the partner"}`, undefined, `${id}: ${b.why}`);
      return { ok: true };
    });
  }

  /* ----- protected payments a buyer says are wrong ----- */
  app.get("/admin/api/holds", async () =>
    json((await (deps.hold?.disputes() ?? [])).map(({ hold: h, ...d }) => ({ ...d, id: h.id, amountCents: h.amountCents, shop: { id: h.merchantId, name: h.shop, reference: h.reference }, tracking: h.tracking ?? null, notes: h.notes, openedAt: new Date((h.disputedAt ?? 0) * 1000), decision: h.decision ?? null }))),
  );
  if (deps.hold) {
    const hold = deps.hold;
    app.post("/admin/api/holds/:id/decide", { schema: { params: obj({ id: { type: "string", pattern: "^0x[0-9a-f]{64}$" } }, ["id"]), body: obj({ toShopBps: { type: "integer", minimum: 0, maximum: 10_000 }, why: { type: "string", minLength: 10, maxLength: 600 }, proof: PROOF }, ["toShopBps", "why", "proof"]) } }, async (req) => {
      await stepUp(req);
      const id = (req.params as { id: string }).id;
      const b = req.body as { toShopBps: number; why: string };
      await hold.decide(id, b.toShopBps, deps.auth.session(tokenOf(req), req.headers["x-recievr-away"] === undefined)?.email ?? "owner", b.why);
      await audit(req, `protected payment decided: ${b.toShopBps / 100}% to the shop`, undefined, `${id}: ${b.why}`);
      return { ok: true };
    });
  }

  /* ----- payouts the signer holds for a person ----- */
  app.get("/admin/api/approvals", async () => {
    if (!deps.signer) return { available: false, approvals: [], credentials: [], rpId: null };
    const r = await deps.signer.approvals();
    return { available: true, ...r };
  });
  const APR = { type: "string", pattern: "^apr_[0-9a-f]{18}$" };
  const B64U = { type: "string", minLength: 16, maxLength: 4096, pattern: "^[A-Za-z0-9_-]+$" };
  app.post(
    "/admin/api/approvals/:id/approve",
    { schema: { params: obj({ id: APR }, ["id"]), body: obj({ id: B64U, response: obj({ authenticatorData: B64U, clientDataJSON: B64U, signature: B64U }, ["authenticatorData", "clientDataJSON", "signature"]) }, ["id", "response"]) } },
    async (req) => {
      if (!deps.signer) throw new EngineError("NOT_FOUND", "No signer is connected.");
      const id = (req.params as { id: string }).id;
      const b = req.body as { id: string; response: { authenticatorData: string; clientDataJSON: string; signature: string } };
      // The signer checks this passkey answer itself; this server only carries it.
      try {
        await deps.signer.decide(id, "approve", { credentialId: b.id, authenticatorData: b.response.authenticatorData, clientDataJSON: b.response.clientDataJSON, signature: b.response.signature });
      } catch (err) {
        await audit(req, "payout approval refused by the signer", undefined, `${id}: ${(err as Error).message}`);
        throw new EngineError("FORBIDDEN", "That approval wasn't accepted. Use a passkey listed as an approver, on this dashboard's own address, and try again.");
      }
      await audit(req, "payout approved", undefined, id);
      return { ok: true };
    },
  );
  app.post("/admin/api/approvals/:id/reject", { schema: { params: obj({ id: APR }, ["id"]), body: obj({ proof: PROOF }, ["proof"]) } }, async (req) => {
    await stepUp(req);
    if (!deps.signer) throw new EngineError("NOT_FOUND", "No signer is connected.");
    const id = (req.params as { id: string }).id;
    await deps.signer.decide(id, "reject");
    await audit(req, "payout declined", undefined, id);
    return { ok: true };
  });

  /* ----- the dashboard page ----- */
  if (deps.dist) {
    const dist = deps.dist;
    const page = async (_req: FastifyRequest, reply: FastifyReply) => {
      const html = await readFile(join(dist, "index.html"), "utf8").catch(() => null);
      if (!html) return reply.code(503).type("text/plain").send("dashboard not built: pnpm --filter @recievr/admin build");
      return reply.header("content-security-policy", PAGE_CSP).type("text/html; charset=utf-8").send(html);
    };
    app.get("/", async (_req, reply) => reply.redirect("/admin/"));
    app.get("/admin", async (_req, reply) => reply.redirect("/admin/"));
    app.get("/admin/", page);
    app.get("/admin/assets/:file", (req, reply) => sendBuilt(req, reply, dist, "private, max-age=31536000, immutable"));
  }

  return app;
}
