/**
 * Security primitives shared by the API, the checkout and merchant SDKs.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const b64url = (b: Buffer): string => b.toString("base64url");

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/* ---------- webhooks ---------- */

/** Reject deliveries older or newer than this, so a captured request can't be replayed later. */
export const WEBHOOK_TOLERANCE_SECONDS = 300;

export function newWebhookSecret(): string {
  return `whsec_${b64url(randomBytes(32))}`;
}

/** `Recievr-Signature: t=<unix seconds>,v1=<hex hmac-sha256 of "t.body">` */
export function signWebhook(secret: string, body: string, nowSeconds: number): string {
  const sig = createHmac("sha256", secret).update(`${nowSeconds}.${body}`).digest("hex");
  return `t=${nowSeconds},v1=${sig}`;
}

export type WebhookCheck = { ok: true; timestamp: number } | { ok: false; reason: "malformed" | "stale" | "bad_signature" };

/**
 * Verifies a delivery against every active secret, so a merchant can rotate
 * secrets without dropping events. Checks the raw body, before any parsing.
 */
export function verifyWebhook(secrets: readonly string[], header: string, rawBody: string, nowSeconds: number, toleranceSeconds = WEBHOOK_TOLERANCE_SECONDS): WebhookCheck {
  let t: number | undefined;
  const sigs: string[] = [];
  for (const part of header.split(",")) {
    const [k, v] = part.trim().split("=", 2);
    if (k === "t" && v && /^\d{1,12}$/.test(v)) t = Number(v);
    else if (k === "v1" && v && /^[0-9a-f]{64}$/.test(v)) sigs.push(v);
  }
  if (t === undefined || sigs.length === 0) return { ok: false, reason: "malformed" };
  if (Math.abs(nowSeconds - t) > toleranceSeconds) return { ok: false, reason: "stale" };
  for (const secret of secrets) {
    const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
    if (sigs.some((s) => safeEqual(s, expected))) return { ok: true, timestamp: t };
  }
  return { ok: false, reason: "bad_signature" };
}

/* ---------- API keys ---------- */

export type KeyKind = "secret" | "publishable";
export type KeyEnv = "live" | "test";

export type IssuedKey = {
  /** Shown to the merchant once, never stored. */
  plaintext: string;
  /** Public lookup id, safe to log. */
  keyId: string;
  /** What is stored: HMAC of the secret part under a server-side pepper. */
  hash: string;
  kind: KeyKind;
  env: KeyEnv;
};

const KEY_RE = /^rc(sk|pk)_(live|test)_([A-Za-z0-9]{12})_([A-Za-z0-9_-]{43})$/;

const hashSecret = (pepper: string, secret: string): string => createHmac("sha256", pepper).update(secret).digest("hex");

export function issueApiKey(kind: KeyKind, env: KeyEnv, pepper: string): IssuedKey {
  if (pepper.length < 32) throw new RangeError("pepper too short");
  const keyId = randomBytes(9).toString("base64url").replace(/[-_]/g, "x").slice(0, 12);
  const secret = b64url(randomBytes(32));
  const prefix = kind === "secret" ? "rcsk" : "rcpk";
  return { plaintext: `${prefix}_${env}_${keyId}_${secret}`, keyId, hash: hashSecret(pepper, secret), kind, env };
}

export type ParsedKey = { kind: KeyKind; env: KeyEnv; keyId: string; secret: string };

export function parseApiKey(plaintext: string): ParsedKey | null {
  const m = KEY_RE.exec(plaintext);
  if (!m) return null;
  return { kind: m[1] === "sk" ? "secret" : "publishable", env: m[2] as KeyEnv, keyId: m[3] as string, secret: m[4] as string };
}

export function verifyApiKey(plaintext: string, stored: { hash: string; revokedAt?: Date | null }, pepper: string): boolean {
  const p = parseApiKey(plaintext);
  if (!p || stored.revokedAt) return false;
  return safeEqual(hashSecret(pepper, p.secret), stored.hash);
}

/* ---------- restricted keys ---------- */

/**
 * What a restricted key may do. A project's main secret key can do all of it;
 * a restricted key only what it was given, so a key on a storefront that only
 * creates checkouts can't send money out if it leaks.
 */
export const API_SCOPES = ["sessions:write", "sessions:read", "payouts:read", "payouts:write"] as const;
export type ApiScope = (typeof API_SCOPES)[number];

export type IssuedRestrictedKey = { plaintext: string; keyId: string; hash: string; env: KeyEnv };

/** The project id is part of the key (hex), so it is found without a lookup table. */
const RESTRICTED_RE = /^rcrk_(live|test)_([0-9a-f]{2,128})_([A-Za-z0-9]{12})_([A-Za-z0-9_-]{43})$/;

export function issueRestrictedKey(merchantId: string, env: KeyEnv, pepper: string): IssuedRestrictedKey {
  if (pepper.length < 32) throw new RangeError("pepper too short");
  const keyId = randomBytes(9).toString("base64url").replace(/[-_]/g, "x").slice(0, 12);
  const secret = b64url(randomBytes(32));
  return { plaintext: `rcrk_${env}_${Buffer.from(merchantId, "utf8").toString("hex")}_${keyId}_${secret}`, keyId, hash: hashSecret(pepper, secret), env };
}

export function parseRestrictedKey(plaintext: string): { env: KeyEnv; merchantId: string; keyId: string; secret: string } | null {
  const m = RESTRICTED_RE.exec(plaintext);
  if (!m || (m[2] as string).length % 2) return null;
  return { env: m[1] as KeyEnv, merchantId: Buffer.from(m[2] as string, "hex").toString("utf8"), keyId: m[3] as string, secret: m[4] as string };
}

export function verifyRestrictedKey(plaintext: string, stored: { keyId: string; hash: string; revokedAt?: Date | null }, pepper: string): boolean {
  const p = parseRestrictedKey(plaintext);
  if (!p || stored.revokedAt || p.keyId !== stored.keyId) return false;
  return safeEqual(hashSecret(pepper, p.secret), stored.hash);
}

/* ---------- checkout session tokens ---------- */

/**
 * The token in a hosted checkout URL. Unguessable, single session, and only
 * its hash is stored, so a database read can't be turned into live links.
 */
export function newClientToken(env: KeyEnv = "live"): { token: string; hash: string } {
  // Same length either way. A test token says so, so a gateway can send it to the
  // sandbox; a live token never starts with that marker. 228 random bits for test, 256 for live.
  let token: string;
  do token = env === "test" ? `cs_test_${b64url(randomBytes(32)).slice(0, 38)}` : `cs_${b64url(randomBytes(32))}`;
  while (env === "live" && isTestClientToken(token));
  return { token, hash: hashClientToken(token) };
}

export function isTestClientToken(token: string): boolean {
  return token.startsWith("cs_test_");
}

export function hashClientToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/* ---------- idempotency ---------- */

/** Fingerprint of a request body with keys in a stable order. */
export function requestFingerprint(method: string, path: string, body: unknown): string {
  const canon = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canon)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.keys(v as object)
              .sort()
              .map((k) => [k, canon((v as Record<string, unknown>)[k])]),
          )
        : v;
  return createHash("sha256").update(`${method.toUpperCase()} ${path}\n${JSON.stringify(canon(body))}`).digest("hex");
}

export type IdempotencyRecord = { fingerprint: string; response: unknown };

export type IdempotencyOutcome = { kind: "new" } | { kind: "replay"; response: unknown } | { kind: "conflict" };

/** Same key and same request replays the first response; same key, different request is refused. */
export function checkIdempotency(existing: IdempotencyRecord | undefined, fingerprint: string): IdempotencyOutcome {
  if (!existing) return { kind: "new" };
  return existing.fingerprint === fingerprint ? { kind: "replay", response: existing.response } : { kind: "conflict" };
}

/* ---------- embedding ---------- */

/**
 * Normalizes an origin a merchant allows the checkout to be embedded in.
 * HTTPS only; plain HTTP only for localhost in test mode.
 */
export function normalizeOrigin(input: string, testMode: boolean): string | null {
  let u: URL;
  try {
    u = new URL(input);
  } catch {
    return null;
  }
  if (u.username || u.password || (u.pathname !== "/" && u.pathname !== "") || u.search || u.hash) return null;
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  if (u.protocol === "https:" || (testMode && local && u.protocol === "http:")) return u.origin;
  return null;
}

export function isAllowedOrigin(origin: string, allowed: readonly string[]): boolean {
  return allowed.includes(origin);
}

/** `frame-ancestors` for the hosted checkout page of one merchant. */
export function frameAncestors(allowed: readonly string[]): string {
  return allowed.length === 0 ? "frame-ancestors 'none'" : `frame-ancestors ${allowed.join(" ")}`;
}
