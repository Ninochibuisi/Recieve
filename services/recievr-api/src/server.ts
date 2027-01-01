/**
 * The Recievr HTTP API.
 *
 *   Merchant API (server to server, secret key):  /v1/sessions, /v1/payouts, ...
 *   Hosted checkout (browser, checkout token):    /v1/checkout, /v1/checkout/quote, /v1/checkout/status
 *
 * Hardening: strict schemas (unknown fields rejected, no type coercion),
 * small bodies, per-IP rate limits on top of per-key limits, security
 * headers on every response, CORS only for the checkout origin on checkout
 * routes, secret keys refused from browsers, errors that never leak
 * internals, credentials redacted from logs.
 */
import { sendBuilt } from "./built-files.js";
import { checkDelivery, type SalePage } from "@recievr/engine";
import { salePageHtml, type SalePageInput } from "./sale-page.js";
import type { LocalRates } from "./local-prices.js";
import { safeRequestLog } from "./log-safe.js";
import { localRoutes, type LocalService } from "./local.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { CHAINS, FEE_LEVEL, NATIVE, SAME_COIN_CHAINS, VERIFIED_TOKENS, confirmationsFor, etaSeconds, isCheckoutChain, isSameToken, settlementAsset, take, BoundedMap, clientKeys, type Bucket, type ChainId, type Token } from "@recievr/core";
import type { LivePrices } from "@recievr/chain";
import { cardRoutes, type CardService } from "./cards.js";
import { holdRoutes, type HoldService } from "./hold.js";
import { CONSENT_LANGUAGES, EngineError, RECEIPT_CONSENT, REPORT_CATEGORIES, SIMULATED_OUTCOMES, refundedCents, type CheckoutView, type ConsentLanguage, type RecievrEngine, type PayoutService, type ReportCategory, type SandboxSimulator, type Session, type SimulatedOutcome } from "@recievr/engine";

export type ServerDeps = {
  /** What stops this process taking traffic right now; empty when ready. */
  ready?: () => Promise<string[]>;
  engine: RecievrEngine;
  payouts: PayoutService;
  prices: Pick<LivePrices, "price">;
  /** Approximate local prices, shown beside the dollar price and used for nothing else. */
  localRates?: () => LocalRates | null;
  checkoutOrigin: string;
  /** Chains where deposits are watched (receiving works end to end). */
  depositChains: ChainId[];
  /** Of those, the ones whose own coin (ETH, BNB...) is watched too. */
  nativeDepositChains?: ChainId[];
  /** Chains with a deployed router (wallet payments). */
  walletChains: ChainId[];
  /**
   * Builds the wallet transaction for a router payment (a fresh exchange
   * route when the coin needs converting). Absent: wallet payments are off.
   */
  walletTx?: (p: Awaited<ReturnType<RecievrEngine["walletPayment"]>>) => Promise<WalletTx>;
  /**
   * Symbols that currently have enough agreeing live price sources. Tokens
   * that can't be priced aren't offered, so a customer never picks one that
   * would be refused. Undefined offers everything (tests).
   */
  priceable?: () => ReadonlySet<string>;
  slippageBps: number;
  adminToken: string | null;
  production: boolean;
  /** Built checkout (apps/recievr-checkout/dist). When set, the API serves it at /pay. */
  checkoutDist?: string | null;
  /** The public site's origin. It alone may frame the demo checkout, which shows made-up data only. */
  siteOrigin?: string;
  trustProxy?: boolean;
  logger?: boolean;
  /**
   * The sandbox's payment simulator. Only a sandbox server has one; elsewhere the /v1/test routes
   * don't exist at all.
   */
  sandbox?: SandboxSimulator;
  /**
   * Blocked countries for customers, read from the edge's country header (for example cf-ipcountry).
   * Without a header name nothing is read, and the country the customer gives is still checked.
   */
  geo?: { header: string; blocked: readonly string[] };
  /** Paying with local money. Absent, and nothing sets it yet, its routes don't exist. */
  local?: LocalService;
  /** Paying by card, in the business's own account with a card provider. */
  cards?: CardService;
  /** Protected payments. Absent, and nothing sets it yet, its routes don't exist. */
  hold?: HoldService;
};

/** What the customer's wallet sends: exact allowances first (never unlimited), then the payment. */
export type WalletTx = { chainId: number; approvals: { token: string; spender: string; amount: string; data: string }[]; to: string; data: string; value: string };

const STATUS: Record<EngineError["code"], number> = {
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  RATE_LIMITED: 429,
  IDEMPOTENCY_CONFLICT: 409,
  INVALID_REQUEST: 400,
  NOT_FOUND: 404,
  QUOTE_REFUSED: 422,
  SESSION_CLOSED: 409,
  BUSY: 503,
};

const SECURITY_HEADERS = {
  "strict-transport-security": "max-age=63072000; includeSubDomains; preload",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  // No business, payment link or checkout is ever listed by a search engine.
  "x-robots-tag": "noindex, nofollow, noarchive",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "cross-origin-resource-policy": "same-site",
  "cache-control": "no-store",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

/** bigint-safe JSON body. */
const out = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));

const bearer = (req: FastifyRequest) => {
  const h = req.headers.authorization;
  // The main secret key, or a restricted key (which carries the project id, hex, before its own id).
  const m = typeof h === "string" ? /^Bearer (rcsk_(?:live|test)_[A-Za-z0-9]{12}_[A-Za-z0-9_-]{43}|rcrk_(?:live|test)_[0-9a-f]{2,128}_[A-Za-z0-9]{12}_[A-Za-z0-9_-]{43})$/.exec(h) : null;
  if (!m) throw new EngineError("UNAUTHORIZED", "invalid API key");
  return m[1] as string;
};
/** The checkout's demo: no token, made-up shop and wallet, nothing real behind it. */
export const DEMO_SESSION = "sess_demo000001";

const checkoutToken = (req: FastifyRequest) => {
  const t = req.headers["x-checkout-token"];
  if (typeof t !== "string" || !/^cs_[A-Za-z0-9_-]{43}$/.test(t)) throw new EngineError("NOT_FOUND", "checkout not found");
  return t;
};
const idemKey = (req: FastifyRequest) => {
  const k = req.headers["idempotency-key"];
  if (typeof k !== "string") throw new EngineError("INVALID_REQUEST", "an Idempotency-Key header is required");
  return k;
};

/* ---------- what the checkout page sees ---------- */

const optionId = (t: Token) => `${t.chain}:${t.address}`;

export function checkoutOptions(deps: Pick<ServerDeps, "depositChains" | "walletChains" | "priceable" | "nativeDepositChains">) {
  const native = (c: ChainId) => (deps.nativeDepositChains ?? []).includes(c);
  const POPULAR = new Set(["USDC", "USDT", "ETH", "BTC"]);
  const priced = deps.priceable?.();
  return VERIFIED_TOKENS.filter((t) => {
    if (!isCheckoutChain(t.chain)) return false;
    if (priced && t.class !== "usd-stable" && !priced.has(t.symbol)) return false;
    // EVM networks take tokens, and their own coin where watched; same-coin networks (Bitcoin) take only their coin.
    const sameCoin = SAME_COIN_CHAINS.includes(t.chain);
    const deposit = deps.depositChains.includes(t.chain) && (sameCoin ? t.address === NATIVE && native(t.chain) : (t.address !== NATIVE || native(t.chain)) && CHAINS[t.chain].family === "evm");
    const wallet = deps.walletChains.includes(t.chain);
    return deposit || wallet;
  }).map((t) => ({
    id: optionId(t),
    chain: t.chain,
    chainName: CHAINS[t.chain].name,
    address: t.address,
    symbol: t.symbol,
    name: t.name,
    decimals: t.decimals,
    stable: t.class === "usd-stable",
    popular: POPULAR.has(t.symbol),
    modes: [...(deps.walletChains.includes(t.chain) ? ["wallet"] : []), ...(deps.depositChains.includes(t.chain) && (t.address !== NATIVE || native(t.chain)) && (!SAME_COIN_CHAINS.includes(t.chain) || t.address === NATIVE) ? ["deposit"] : [])],
  }));
}

function progressOf(v: CheckoutView, s?: Session) {
  switch (v.state) {
    case "open":
    case "awaiting_payment":
      return { step: "awaiting" };
    case "confirming":
      return v.progress ? { step: "confirming", have: v.progress.have, need: v.progress.need, etaSeconds: v.progress.etaSeconds, detectedAt: Date.now() } : { step: "detected", at: Date.now() };
    case "held":
      return { step: "review" };
    case "expired":
      return { step: "expired" };
    case "underpaid": {
      const short = v.short ?? { receivedCents: 0, missingCents: v.amountCents };
      // A top-up is only offered in dollar stablecoins, where the missing amount is exact.
      const q = v.quote;
      const token = q && VERIFIED_TOKENS.find((t) => t.chain === q.chain && t.address.toLowerCase() === q.token.toLowerCase());
      const topUp = q?.depositAddress && token?.class === "usd-stable" ? { address: q.depositAddress, symbol: q.symbol, chainName: CHAINS[q.chain].name } : undefined;
      return { step: "underpaid", receivedCents: short.receivedCents, missingCents: short.missingCents, ...(topUp ? { topUp } : {}) };
    }
    default:
      // paid, converting, forwarding, settled: the customer's part is done.
      return { step: "completed", txHash: v.payment?.txHash ?? "", paidAt: v.paidAt ? Date.parse(v.paidAt) : Date.now(), detectedAt: s?.createdAt.getTime() ?? Date.now() };
  }
}

/* ---------- server ---------- */

export function buildServer(deps: ServerDeps): FastifyInstance {
  // The sandbox has no deployed contracts, so it can't offer paying from a wallet.
  if (deps.sandbox && deps.walletChains.length) throw new Error("a sandbox server takes no wallet payments");
  const app = Fastify({
    bodyLimit: 16_384,
    trustProxy: deps.trustProxy ?? false,
    logger: deps.logger ? { ...safeRequestLog, redact: ["req.headers.authorization", 'req.headers["x-checkout-token"]', 'req.headers["x-approval-key"]', 'req.headers["x-admin-token"]'] } : false,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false, allErrors: false } },
    genReqId: () => `req_${Math.random().toString(36).slice(2, 12)}`,
  });

  // Per client: IPv4 by address, IPv6 by /64 and, more loosely, by /48. Least recently
  // seen clients are forgotten first, so a flood can neither grow nor wipe the table.
  const ipBuckets = new BoundedMap<string, Bucket>(100_000);
  const CLIENT_LIMITS = { ip: { burst: 120, perSecond: 20 }, "v6/64": { burst: 120, perSecond: 20 }, "v6/48": { burst: 480, perSecond: 80 } } as const;
  const checkoutRoute = (url: string) => url.startsWith("/v1/checkout");

  app.addHook("onRequest", async (req, reply) => {
    // Per-IP limit across the whole API.
    const now = Date.now();
    let r = { allowed: true, retryAfterMs: 0 };
    for (const k of clientKeys(req.ip)) {
      const limit = k.scope === "v6/56" ? null : CLIENT_LIMITS[k.scope];
      if (!limit) continue;
      const t = take(ipBuckets.get(k.key), limit, now);
      ipBuckets.set(k.key, t.bucket);
      if (!t.allowed && t.retryAfterMs > r.retryAfterMs) r = { allowed: false, retryAfterMs: t.retryAfterMs };
    }
    if (!r.allowed) {
      reply.header("retry-after", Math.ceil(r.retryAfterMs / 1000));
      return reply.code(429).send({ error: { code: "RATE_LIMITED", message: "too many requests" } });
    }
    const origin = req.headers.origin;
    if (checkoutRoute(req.url) && deps.geo) {
      const c = String(req.headers[deps.geo.header] ?? "").toUpperCase();
      if (c && deps.geo.blocked.includes(c)) return reply.code(451).send({ error: { code: "FORBIDDEN", message: "Payments aren't available in your region." } });
    }
    if (checkoutRoute(req.url)) {
      if (origin === deps.checkoutOrigin) {
        reply.header("access-control-allow-origin", origin);
        reply.header("vary", "Origin");
        reply.header("access-control-allow-headers", "content-type, x-checkout-token");
        reply.header("access-control-allow-methods", "GET, POST");
        reply.header("access-control-max-age", "600");
      }
      if (req.method === "OPTIONS") return reply.code(origin === deps.checkoutOrigin ? 204 : 403).send();
    } else if (origin !== undefined && req.url.startsWith("/v1/partner/") && origin === deps.local?.deps.partnerOrigin) {
      reply.header("access-control-allow-origin", origin);
      reply.header("vary", "Origin");
      reply.header("access-control-allow-headers", "content-type, authorization");
      reply.header("access-control-allow-methods", "GET, POST");
      reply.header("access-control-max-age", "600");
      reply.header("cross-origin-resource-policy", "cross-origin");
      if (req.method === "OPTIONS") return reply.code(204).send();
    } else if (origin !== undefined && req.url.startsWith("/v1/")) {
      // Secret keys belong on servers. A browser call means a leaked key or a forged page.
      return reply.code(403).send({ error: { code: "FORBIDDEN", message: "the merchant API can't be called from a browser; keep secret keys on your server" } });
    }
  });

  // The request log a developer sees in the dashboard: merchant API calls made with a working key.
  // Path, method, status and timing only. Never the query, the body or the key itself.
  app.addHook("onResponse", async (req, reply) => {
    const path = req.url.split("?")[0] ?? "";
    if (!path.startsWith("/v1/") || checkoutRoute(path) || path.startsWith("/v1/merchants") || path.startsWith("/v1/partner") || req.method === "OPTIONS") return;
    const h = req.headers.authorization;
    if (typeof h !== "string" || !h.startsWith("Bearer ")) return;
    const ms = Math.round(reply.elapsedTime);
    void (async () => {
      const who = await deps.engine.whoIs(h.slice(7));
      if (!who) return;
      await deps.engine.logRequest({ merchantId: who.merchantId, method: req.method, path: path.slice(0, 200), status: reply.statusCode, ms, key: { kind: who.kind, keyId: who.keyId }, requestId: String(req.id) });
    })().catch((e) => req.log?.warn?.({ err: e }, "request log write failed"));
  });

  const isPage = (url: string) => url.startsWith("/pay") || url === "/" || url.startsWith("/?") || url.startsWith("/assets/");
  app.addHook("onSend", async (req, reply, payload) => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
      // The checkout page sets its own policy (frame-ancestors per merchant) and caching.
      if (isPage(req.url) && (k === "x-frame-options" || (["content-security-policy", "cache-control", "cross-origin-resource-policy"].includes(k) && reply.getHeader(k)))) continue;
      // A payment link's own page sets a policy that allows its inline style and nothing else.
      if ((req.url.startsWith("/l/") || req.url.startsWith("/r/") || req.url.startsWith("/p/") || req.url.startsWith("/i/")) && k === "content-security-policy" && reply.getHeader(k)) continue;
      if (req.url.startsWith("/v1/partner/") && k === "cross-origin-resource-policy" && reply.getHeader(k)) continue;
      if (req.url.startsWith("/img/") && k === "cache-control" && reply.getHeader(k)) continue;
      reply.header(k, v);
    }
    return payload;
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof EngineError) {
      if (err.code === "RATE_LIMITED") reply.header("retry-after", Math.max(1, Math.ceil(err.retryAfterMs / 1000)));
      return reply.code(STATUS[err.code]).send({ error: { code: err.code, message: err.message } });
    }
    const e = err as { validation?: unknown; statusCode?: number; code?: string };
    if (e.validation || e.code === "FST_ERR_CTP_INVALID_MEDIA_TYPE" || e.code === "FST_ERR_CTP_EMPTY_JSON_BODY" || (e.statusCode && e.statusCode < 500)) {
      return reply.code(e.statusCode && e.statusCode < 500 ? e.statusCode : 400).send({ error: { code: "INVALID_REQUEST", message: "the request is not valid" } });
    }
    req.log?.error?.(err);
    return reply.code(500).send({ error: { code: "INTERNAL", message: "something went wrong", request_id: req.id } });
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: { code: "NOT_FOUND", message: "not found" } }));

  const S = {
    id: { type: "string", pattern: "^[A-Za-z0-9_-]{8,64}$" },
    chain: { type: "string", enum: Object.keys(CHAINS) },
    obj: (props: Record<string, unknown>, required: string[]) => ({ type: "object", additionalProperties: false, properties: props, required }),
  };

  app.get("/healthz", async () => ({ ok: true }));
  // For the load balancer: 503 while this process can't serve. Says what is wrong in words only, no internals.
  app.get("/readyz", async (_req, reply) => {
    const problems = deps.ready ? await deps.ready().catch(() => ["not ready"]) : [];
    return problems.length ? reply.code(503).send({ ok: false, problems }) : { ok: true };
  });

  /* ----- merchant onboarding (admin; off unless RECIEVR_ALLOW_ONBOARDING=1) ----- */
  if (deps.adminToken) app.post(
    "/v1/merchants",
    {
      schema: {
        body: S.obj(
          {
            name: { type: "string", minLength: 1, maxLength: 80 },
            domain: { type: "string", minLength: 3, maxLength: 253, pattern: "^[a-z0-9.-]+$" },
            webhook_url: { type: "string", maxLength: 2048 },
            allowed_origins: { type: "array", maxItems: 10, items: { type: "string", maxLength: 255 } },
            settlement: S.obj({ chain: S.chain, symbol: { type: "string", enum: ["USDC", "USDT"] }, address: { type: "string", maxLength: 100 } }, ["chain", "symbol", "address"]),
            settlement_xpub: { type: "string", minLength: 100, maxLength: 120, pattern: "^xpub[1-9A-HJ-NP-Za-km-z]+$" },
            referral_code: { type: "string", pattern: "^[A-Za-z2-9]{8}$" },
            single_address: { type: "boolean" },
          },
          ["name", "domain", "webhook_url", "allowed_origins", "settlement"],
        ),
      },
    },
    async (req, reply) => {
      const t = req.headers["x-admin-token"];
      if (!deps.adminToken || typeof t !== "string" || t.length !== deps.adminToken.length || !timingEq(t, deps.adminToken)) throw new EngineError("UNAUTHORIZED", "admin only");
      const b = req.body as { name: string; domain: string; webhook_url: string; allowed_origins: string[]; settlement: { chain: ChainId; symbol: string; address: string }; settlement_xpub?: string; referral_code?: string; single_address?: boolean };
      const r = await deps.engine.registerMerchant({ name: b.name, domain: b.domain, webhookUrl: b.webhook_url, allowedOrigins: b.allowed_origins, settlement: b.settlement, ...(b.settlement_xpub ? { settlementXpub: b.settlement_xpub } : {}), ...(b.referral_code ? { referralCode: b.referral_code } : {}), ...(b.single_address ? { singleAddress: true } : {}) });
      return reply.code(201).send({ id: r.merchant.id, api_key: r.apiKey, webhook_secret: r.webhookSecret, note: "Shown once. Store them in your server's secret manager." });
    },
  );

  /* ----- receiving: sessions ----- */
  const CUSTOMER = S.obj({ id: { type: "string", minLength: 1, maxLength: 64 }, email: { type: "string", minLength: 3, maxLength: 120 }, name: { type: "string", maxLength: 100 } }, []);
  app.post("/v1/sessions", { schema: { body: S.obj({ amount_cents: { type: "integer", minimum: 100, maximum: 100_000_000 }, reference: { type: "string", minLength: 1, maxLength: 100 }, customer: CUSTOMER }, ["amount_cents", "reference"]) } }, async (req, reply) => {
    const r = await deps.engine.createSession(bearer(req), req.body as { amount_cents: number; reference: string; customer?: { id?: string; email?: string; name?: string } }, idemKey(req));
    return reply.code(201).send(r);
  });

  const sessionOut = (s: Session) =>
    out({ id: s.id, state: s.state, amount_cents: s.amountCents, reference: s.reference, created_at: s.createdAt, expires_at: s.expiresAt, payment: s.payment ?? null, customer: s.customer ?? null, refunded_cents: refundedCents(s, false), paid_with: s.quote ? { chain: s.quote.token.chain, symbol: s.quote.token.symbol, amount: s.quote.payAmount } : null, forwarder: deps.engine.forwarderOf(s) });
  app.get("/v1/sessions/:id", { schema: { params: S.obj({ id: S.id }, ["id"]) } }, async (req) => sessionOut(await deps.engine.getSession(bearer(req), (req.params as { id: string }).id)));

  /* ----- sandbox only: simulated payments. Not registered anywhere else, so live answers 404. ----- */
  const sim = deps.sandbox;
  if (sim) {
    app.post(
      "/v1/test/sessions/:id/simulate",
      { schema: { params: S.obj({ id: S.id }, ["id"]), body: S.obj({ outcome: { type: "string", enum: [...SIMULATED_OUTCOMES] } }, ["outcome"]) } },
      async (req) => {
        const key = bearer(req);
        if (!key.startsWith("rcsk_test_") && !key.startsWith("rcrk_test_")) throw new EngineError("UNAUTHORIZED", "simulations take a test key");
        return sessionOut(await sim.simulate(key, (req.params as { id: string }).id, (req.body as { outcome: SimulatedOutcome }).outcome));
      },
    );
  }

  /* ----- sending: payouts ----- */
  app.post("/v1/payout-destinations", { schema: { body: S.obj({ chain: S.chain, symbol: { type: "string", enum: ["USDC", "USDT"] }, address: { type: "string", maxLength: 100 }, label: { type: "string", maxLength: 60 } }, ["chain", "symbol", "address"]) } }, async (req, reply) => {
    const b = req.body as { chain: ChainId; symbol: string; address: string; label?: string };
    return reply.code(201).send(out(await deps.payouts.addDestination(bearer(req), b)));
  });
  app.get("/v1/payout-destinations", async (req) => out({ data: await deps.payouts.listDestinations(bearer(req)) }));
  app.post("/v1/top-up-addresses", { schema: { body: S.obj({ chain: S.chain }, ["chain"]) } }, async (req, reply) => reply.code(201).send(await deps.payouts.topUpAddress(bearer(req), (req.body as { chain: ChainId }).chain)));
  app.get("/v1/balance", async (req) => out({ data: await deps.payouts.balance(bearer(req)) }));
  app.post("/v1/approval-key", async (req, reply) => reply.code(201).send({ approval_key: await deps.payouts.issueApprovalKey(bearer(req)), note: "Shown once. Keep it apart from your API key." }));
  app.post("/v1/payouts", { schema: { body: S.obj({ destination_id: S.id, amount: { type: "string", maxLength: 20 }, reference: { type: "string", minLength: 1, maxLength: 100 } }, ["destination_id", "amount", "reference"]) } }, async (req, reply) => {
    return reply.code(201).send(out(await deps.payouts.createPayout(bearer(req), req.body as { destination_id: string; amount: string; reference: string }, idemKey(req))));
  });
  app.get("/v1/payouts/:id", { schema: { params: S.obj({ id: S.id }, ["id"]) } }, async (req) => out(await deps.payouts.getPayout(bearer(req), (req.params as { id: string }).id)));
  app.post("/v1/payouts/:id/approve", { schema: { params: S.obj({ id: S.id }, ["id"]) } }, async (req) => {
    const k = req.headers["x-approval-key"];
    return out(await deps.payouts.approvePayout(bearer(req), typeof k === "string" ? k : "", (req.params as { id: string }).id));
  });
  app.post("/v1/payouts/:id/cancel", { schema: { params: S.obj({ id: S.id }, ["id"]) } }, async (req) => out(await deps.payouts.cancelPayout(bearer(req), (req.params as { id: string }).id)));

  /* ----- hosted checkout ----- */
  let cached = { at: 0, options: checkoutOptions(deps) };
  const currentOptions = () => {
    if (Date.now() - cached.at > 60_000) cached = { at: Date.now(), options: checkoutOptions(deps) };
    return cached.options;
  };

  // A payment link or invoice: straight to its checkout. A link where the customer chooses the amount asks for it
  // first, on a small page with no script. Anything wrong is a short page in plain words.
  const usd = (c: number) => `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: c % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
  const esc = (x: string) => x.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const page = (title: string, body: string) =>
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>` +
    `<style>:root{--pg:#eef0f3;--cd:#fff;--wl:#f4f5f8;--t1:#0b0d14;--t2:#454c5a;--ln:#dde0e6;--ok:#12703a;--no:#b02318;color-scheme:light dark}@media(prefers-color-scheme:dark){:root{--pg:#0b0d14;--cd:#171a24;--wl:#1e222e;--t1:#f2f4f8;--t2:#c3c8d4;--ln:#2c3140;--ok:#62d892;--no:#ff9a8f}}body{font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:var(--pg);color:var(--t1);-webkit-font-smoothing:antialiased}main{box-sizing:border-box;margin:16px 0;width:min(440px,100% - 28px);background:var(--cd);border-radius:30px;padding:28px 24px;overflow-wrap:anywhere}h1{font-size:22px;font-weight:500;letter-spacing:-.015em;line-height:1.25;margin:0 0 6px}p{margin:0 0 16px;color:var(--t2)}label{display:block;font-weight:500;font-size:14px;margin-bottom:6px}input{box-sizing:border-box;width:100%;font:inherit;padding:14px 16px;border:0;box-shadow:inset 0 0 0 1px var(--ln);border-radius:16px;background:var(--wl);color:inherit}input:focus{outline:0;box-shadow:inset 0 0 0 2px var(--t1)}button{margin-top:16px;width:100%;font:inherit;font-weight:600;padding:12px;border:0;border-radius:999px;background:#151515;color:#fff;cursor:pointer}@media(prefers-color-scheme:dark){button{box-shadow:0 0 0 1px #ffffff2e}}button:focus-visible{outline:3px solid var(--t1);outline-offset:3px}.err{color:var(--no)}.sum{font-size:44px;line-height:1.1;font-weight:500;letter-spacing:-.045em;color:var(--t1);margin:0 0 6px}</style>` +
    `<main>${body}</main></html>`;
  // Browsers hold a form to this list even when our answer sends it on, and the checkout may live at another address.
  const formTo = `'self' ${new URL(deps.checkoutOrigin).origin}`;
  const sendPage = (reply: FastifyReply, code: number, title: string, body: string) =>
    reply
      .code(code)
      .header("cache-control", "no-store")
      .header("content-security-policy", `default-src 'none'; style-src 'unsafe-inline'; form-action ${formTo}; frame-ancestors 'none'; base-uri 'none'`)
      .type("text/html; charset=utf-8")
      .send(page(title, body));
  const host = new URL(deps.checkoutOrigin).host;
  const linkProblem = (e: unknown) =>
    e instanceof EngineError && e.code === "SESSION_CLOSED"
      ? /limit/.test(e.message) ? "This link has sold out." : /partly paid/.test(e.message) ? "Part of this has already been paid. Please contact the business about the rest, so you don't pay twice." : /this part/.test(e.message) ? "This part is paid, thank you. The business will ask for the next part when it's due." : "This invoice is already paid."
      : e instanceof EngineError && e.code === "RATE_LIMITED"
        ? /being paid for/.test(e.message) ? "Every place is being paid for right now. Try again in a few minutes." : "Too many tries. Wait a little and open the link again."
        : e instanceof EngineError && /ended/.test(e.message) ? "This payment link has ended. Ask the shop for a new one." : "This payment link isn't active. Ask the shop for a new one.";
  const toCents = (x: string) => (/^\s*\$?\s*\d{1,9}(\.\d{1,2})?\s*$/.test(x) ? Math.round(Number(x.replace(/[$\s]/g, "")) * 100) : NaN);
  // A refund link: the customer gives their own address, so the business never types it. A small page with no
  // script; the address is asked for twice, and nothing about the order is shown beyond the refund itself.
  app.register(async (r) => {
    r.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 2048 }, (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(body as string))));
    const tokenParam = S.obj({ token: { type: "string", maxLength: 200 } }, ["token"]);
    const params = { schema: { params: tokenParam } };
    const refundProblem = (e: unknown) =>
      e instanceof EngineError && e.code === "RATE_LIMITED"
        ? "Too many tries. Wait a little and open the link again."
        : e instanceof EngineError && e.code === "SESSION_CLOSED"
          ? /cancelled/.test(e.message) ? "This refund was cancelled. Ask the shop if you think that's wrong." : /ended/.test(e.message) ? "This refund link has ended. Ask the shop for a new one." : "Your address has already been given for this refund. The shop sends it from here."
          : "This refund link isn't active. Ask the shop for a new one.";
    const form = (token: string, a: { merchantName: string; amountCents: number; symbol: string; chainName: string; expiresAt: Date }, problem?: string, given = "") =>
      `<h1>Refund from ${esc(a.merchantName)}</h1><p>${usd(a.amountCents)} back to you, in ${esc(a.symbol)} on ${esc(a.chainName)}. Give an address of yours on ${esc(a.chainName)} that can take ${esc(a.symbol)}. Money sent to a wrong address can't be brought back.</p>` +
      `<form method="post" action="/r/${esc(token)}"><label for="address">Your ${esc(a.chainName)} address</label><input id="address" name="address" autocomplete="off" autocapitalize="off" spellcheck="false" required maxlength="100" value="${esc(given)}"${problem ? ' aria-invalid="true" aria-describedby="err"' : ""}>` +
      `<label for="again" style="margin-top:12px">Paste it again</label><input id="again" name="again" autocomplete="off" autocapitalize="off" spellcheck="false" required maxlength="100">` +
      (problem ? `<p id="err" class="err">${esc(problem)}</p>` : "") +
      `<button type="submit">Send my address</button></form><p style="margin:16px 0 0;font-size:14px">Paste it from your wallet. If it's an exchange address, make sure the exchange takes ${esc(a.symbol)} on ${esc(a.chainName)}. This link works until ${esc(a.expiresAt.toISOString().slice(0, 10))}.</p>`;
    // Proof that a payment is real, for whoever the customer or the shop sends it to.
    r.get("/p/:token", params, async (req, reply) => {
      try {
        const x = await deps.engine.proof((req.params as { token: string }).token, req.ip);
        const time = (d: Date) => `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
        const said = {
          paid: ["Paid", `${x.merchantName} has this payment.`],
          part_refunded: ["Paid, partly refunded", `${usd(x.refundedCents)} went back to the customer.`],
          refunded: ["Refunded", "This payment went back to the customer."],
          checking: ["Being checked", `The money arrived and is being reviewed. Don't treat this as paid yet.`],
          not_paid: ["Not paid", "This payment isn't confirmed. Don't treat this as paid."],
        }[x.state] as [string, string];
        const ok = x.state === "paid";
        const rows: [string, string][] = [
          ["Paid to", `${esc(x.merchantName)}<br>${esc(x.merchantDomain)}`],
          ["Order", esc(x.reference)],
          ...(x.paidAt ? [["Paid", esc(time(x.paidAt))] as [string, string]] : []),
          ...(x.byCard ? [["With", "Card"] as [string, string]] : []),
          ...(x.paidWith ? [["With", `${esc(x.paidWith.amount)} ${esc(x.paidWith.symbol)} on ${esc(x.paidWith.chainName)}`] as [string, string]] : []),
        ];
        return sendPage(
          reply,
          200,
          said[0],
          (x.testMode ? `<p class="err"><b>Test payment.</b> No real money moved. This proves nothing.</p>` : "") +
            `<h1 style="color:var(${ok ? "--ok" : "--no"})">${said[0]}</h1><p class="sum">${usd(x.amountCents)}</p><p>${esc(said[1])}</p>` +
            `<dl style="margin:0 0 16px">${rows.map(([k, v]) => `<div style="display:flex;justify-content:space-between;gap:16px;padding:10px 0;border-top:1px solid var(--ln)"><dt style="color:var(--t2)">${k}</dt><dd style="margin:0;text-align:right;overflow-wrap:anywhere">${v}</dd></div>`).join("")}</dl>` +
            // No link to the transaction: it would show the shop's wallet, and everything in it, to whoever holds this page.
            `<p style="font-size:14px;margin:0">Checked just now, ${esc(time(x.checkedAt))}. Real only at <b>${esc(host)}</b>. Don't trust a screenshot.</p>`,
        );
      } catch (e) {
        const slow = e instanceof EngineError && e.code === "RATE_LIMITED";
        return sendPage(reply, slow ? 429 : 404, "Payment", slow ? "<p>Too many tries. Wait a little and open the link again.</p>" : `<h1>No such payment</h1><p>This link doesn't prove a payment. Don't hand anything over because of it.</p>`);
      }
    });
    // A business's income, for the lender or landlord it was shared with.
    r.get("/i/:token", params, async (req, reply) => {
      try {
        const x = await deps.engine.incomeRecord((req.params as { token: string }).token, req.ip);
        const name = (k: string) => new Date(`${k}-01T12:00:00Z`).toLocaleDateString("en-GB", { month: "short", year: "numeric", timeZone: "UTC" });
        const td = (v: string, extra = "") => `<td style="padding:8px 0;border-top:1px solid var(--ln);text-align:right${extra}">${v}</td>`;
        const th = (v: string) => `<th scope="col" style="text-align:right;font-weight:600;padding:0 0 8px">${v}</th>`;
        return sendPage(
          reply,
          200,
          "Income record",
          (x.testMode ? `<p class="err"><b>Test record.</b> No real money moved. This proves nothing.</p>` : "") +
            `<h1>${esc(x.merchantName)}</h1><p>${esc(x.merchantDomain)}</p><p class="sum">${usd(x.receivedCents)}</p><p>received in ${x.months.length} months, from ${x.payments} ${x.payments === 1 ? "payment" : "payments"}${x.refundedCents ? `. ${usd(x.refundedCents)} was refunded` : ""}.</p>` +
            `<table style="width:100%;border-collapse:collapse;font-size:14px;margin:0 0 16px"><thead><tr><th scope="col" style="text-align:left;font-weight:600;padding:0 0 8px">Month</th>${th("Payments")}${th("Received")}${th("Refunded")}</tr></thead><tbody>` +
            x.months.map((r, i) => `<tr><td style="padding:8px 0;border-top:1px solid var(--ln)">${name(r.month)}${i ? "" : " so far"}</td>${td(String(r.payments))}${td(usd(r.receivedCents))}${td(usd(r.refundedCents))}</tr>`).join("") +
            `</tbody></table>` +
            (x.payments ? `<p style="font-size:14px">Paid from <b>${x.payers === 1 ? "one wallet" : `${x.payers} different wallets`}</b>.${x.payers === 1 ? "" : ` The largest paid ${(x.topPayerBps / 100).toFixed(0)}% of the total.`}</p>` : "") +
            `<p style="font-size:14px">Recievr payments only, before fees. If one wallet paid most of it, ask why.</p>` +
            `<p style="font-size:14px;margin:0">Added up just now. Real only at <b>${esc(host)}</b>. Ends on ${esc(x.expiresAt.toISOString().slice(0, 10))}.</p>`,
        );
      } catch (e) {
        const code = e instanceof EngineError ? e.code : "";
        return sendPage(reply, code === "RATE_LIMITED" ? 429 : code === "SESSION_CLOSED" ? 409 : 404, "Income record", code === "RATE_LIMITED" ? "<p>Too many tries. Wait a little and open the link again.</p>" : code === "SESSION_CLOSED" ? "<p>This business has too many payments to add up on this page. Ask it for its monthly statements.</p>" : "<h1>No such record</h1><p>This link has ended or was turned off. Ask the business for a new one.</p>");
      }
    });
    // An invoice's reminders, stopped by the customer. Asked first, because mail scanners open every link.
    const linkParams = { schema: { params: S.obj({ id: { type: "string", maxLength: 80 } }, ["id"]) } };
    r.get("/l/:id/reminders", linkParams, async (req, reply) =>
      sendPage(reply, 200, "Reminders", `<h1>Stop reminders?</h1><p>You won't get more emails about this invoice. You can still pay it.</p><form method="post" action="/l/${esc((req.params as { id: string }).id)}/reminders"><button type="submit">Stop reminders</button></form>`),
    );
    r.post("/l/:id/reminders", linkParams, async (req, reply) => {
      try {
        const x = await deps.engine.customerStopsReminders((req.params as { id: string }).id, req.ip);
        return sendPage(reply, 200, "Reminders", `<h1>Reminders stopped</h1><p>For questions about the invoice, contact ${esc(x.merchantName)}.</p>`);
      } catch (e) {
        return sendPage(reply, e instanceof EngineError && e.code === "RATE_LIMITED" ? 429 : 404, "Reminders", `<h1>Can't open this</h1><p>${linkProblem(e)}</p>`);
      }
    });
    r.get("/r/:token", params, async (req, reply) => {
      const token = (req.params as { token: string }).token;
      try {
        return sendPage(reply, 200, "Refund", form(token, await deps.engine.refundAsk(token, req.ip)));
      } catch (e) {
        return sendPage(reply, e instanceof EngineError && e.code === "RATE_LIMITED" ? 429 : e instanceof EngineError && e.code === "SESSION_CLOSED" ? 410 : 404, "Refund", `<h1>Can't open this refund</h1><p>${refundProblem(e)}</p>`);
      }
    });
    r.post("/r/:token", { schema: { params: tokenParam, body: S.obj({ address: { type: "string", maxLength: 100 }, again: { type: "string", maxLength: 100 } }, ["address", "again"]) } }, async (req, reply) => {
      const token = (req.params as { token: string }).token;
      const b = req.body as { address: string; again: string };
      let ask;
      try {
        ask = await deps.engine.refundAsk(token, req.ip);
      } catch (e) {
        return sendPage(reply, e instanceof EngineError && e.code === "RATE_LIMITED" ? 429 : e instanceof EngineError && e.code === "SESSION_CLOSED" ? 410 : 404, "Refund", `<h1>Can't open this refund</h1><p>${refundProblem(e)}</p>`);
      }
      if (b.address.trim() !== b.again.trim()) return sendPage(reply, 400, "Refund", form(token, ask, "The two addresses aren't the same. Paste the address from your wallet into both.", b.address));
      try {
        const done = await deps.engine.refundAnswer(token, req.ip, b.address);
        return sendPage(reply, 200, "Refund", `<h1>Thanks</h1><p>${esc(ask.merchantName)} will send ${usd(ask.amountCents)} in ${esc(ask.symbol)} on ${esc(ask.chainName)} to:</p><p style="font-family:ui-monospace,monospace;word-break:break-all;color:var(--t1)">${esc(done.to)}</p><p>Check that the start and the end match your wallet. If they don't, tell the shop now.</p>`);
      } catch (e) {
        if (e instanceof EngineError && e.code === "INVALID_REQUEST") return sendPage(reply, 400, "Refund", form(token, ask, `That isn't a ${ask.chainName} address. Copy it again from your wallet.`, b.address));
        return sendPage(reply, e instanceof EngineError && e.code === "RATE_LIMITED" ? 429 : 410, "Refund", `<h1>Can't open this refund</h1><p>${refundProblem(e)}</p>`);
      }
    });
  });

  // A sale page: what's for sale first, then the checkout. Looking at it makes nothing, so a chat app reading it for a
  // preview doesn't start a payment.
  // This browser's own last payment on a link, kept a day, readable by no script and sent to that link only.
  const LAST = "recievr_last";
  const remember = (reply: FastifyReply, id: string, checkoutUrl: string) =>
    reply.header("set-cookie", `${LAST}=${new URL(checkoutUrl).hash.slice(1)}; Path=/l/${id}; Max-Age=86400; HttpOnly; SameSite=Lax${deps.checkoutOrigin.startsWith("https:") ? "; Secure" : ""}`);
  const earlier = async (req: FastifyRequest, id: string) => {
    const token = new RegExp(`(?:^|; )${LAST}=(cs_[A-Za-z0-9_-]{43})(?:;|$)`).exec(req.headers.cookie ?? "")?.[1];
    const was = token ? await deps.engine.linkAgain(id, token) : null;
    if (!was) return null;
    const words = { open: ["You have a payment open.", "Continue"], short: ["Your payment was a little short.", "Finish it"], paying: ["Your payment is on its way.", "See it"], paid: ["You've paid for this.", "See your payment"] }[was.state] as [string, string];
    return { words: words[0], link: words[1], url: was.checkout_url, paid: was.state === "paid" || was.state === "paying", state: was.state };
  };
  const sendSale = (reply: FastifyReply, code: number, id: string, info: Awaited<ReturnType<typeof deps.engine.linkInfo>>, given: SalePageInput["given"], problem?: string, was?: SalePageInput["earlier"] | null) =>
    reply
      .code(code)
      .header("cache-control", "no-store")
      .header("content-security-policy", `default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; form-action ${formTo}; frame-ancestors 'none'; base-uri 'none'`)
      .type("text/html; charset=utf-8")
      .send(
        salePageHtml({
          id,
          url: `${deps.checkoutOrigin.replace(/[/]+$/, "")}/l/${id}`,
          label: info.label,
          merchantName: info.merchantName,
          merchantDomain: info.merchantDomain,
          price: info.custom ? `${usd(info.custom.minCents)} to ${usd(info.custom.maxCents)}` : usd(info.amountCents),
          ...(info.custom ? { custom: { from: usd(info.custom.minCents), to: usd(info.custom.maxCents) } } : {}),
          page: info.page as SalePage,
          ...(info.profile ? { profile: info.profile } : {}),
          ...(info.color ? { color: info.color } : {}),
          feeAdded: info.feeAdded,
          testMode: !deps.engine.livemode,
          ...(given ? { given } : {}),
          ...(problem ? { problem } : {}),
          ...(was ? { earlier: was } : {}),
        }),
      );
  app.register(async (r) => {
    r.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 8192 }, (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(body as string))));
    const text = (maxLength: number) => ({ type: "string", maxLength });
    r.post("/l/:id/buy", { schema: { params: S.obj({ id: { type: "string", maxLength: 80 } }, ["id"]), body: S.obj({ amount: text(20), name: text(200), contact: text(200), address: text(1000) }, []) } }, async (req, reply) => {
      const id = (req.params as { id: string }).id;
      const b = req.body as { amount?: string; name?: string; contact?: string; address?: string };
      try {
        const info = await deps.engine.linkInfo(id);
        if (!info.page) return reply.code(303).redirect(`/l/${id}`, 303);
        let cents: number | undefined;
        if (info.custom) {
          cents = toCents(b.amount ?? "");
          if (!Number.isSafeInteger(cents) || cents < info.custom.minCents || cents > info.custom.maxCents) return sendSale(reply, 400, id, info, b, `Enter an amount from ${usd(info.custom.minCents)} to ${usd(info.custom.maxCents)}.`);
        }
        if (info.page.delivery) {
          try {
            checkDelivery(b);
          } catch (e) {
            return sendSale(reply, 400, id, info, b, (e as Error).message);
          }
        }
        const go = await deps.engine.openLink(id, req.ip, cents, b);
        remember(reply, id, go.checkout_url);
        return reply.code(303).header("cache-control", "no-store").redirect(go.checkout_url, 303);
      } catch (e) {
        return sendPage(reply, e instanceof EngineError && e.code === "RATE_LIMITED" ? 429 : e instanceof EngineError && e.code === "SESSION_CLOSED" ? 410 : 404, "Payment link", `<h1>Can't open this</h1><p>${linkProblem(e)}</p>`);
      }
    });
  });
  app.get("/img/:id", { schema: { params: S.obj({ id: { type: "string", maxLength: 80 } }, ["id"]) } }, async (req, reply) => {
    const data = await deps.engine.publicImage((req.params as { id: string }).id);
    if (!data) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "not found" } });
    // An hour at most, so a picture taken down is soon gone everywhere.
    return reply.header("cache-control", "public, max-age=3600").type("image/jpeg").send(Buffer.from(data));
  });

  app.get("/l/:id", { schema: { params: S.obj({ id: { type: "string", maxLength: 80 } }, ["id"]), querystring: S.obj({ amount: { type: "string", maxLength: 20 }, again: { type: "string", maxLength: 1 } }, []) } }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const asked = (req.query as { amount?: string }).amount;
    try {
      const info = await deps.engine.linkInfo(id);
      const was = await earlier(req, id);
      if (info.page) return sendSale(reply, 200, id, info, info.custom && info.amountCents ? { amount: (info.amountCents / 100).toFixed(2) } : {}, undefined, was);
      if (info.custom) {
        const cents = asked === undefined ? undefined : toCents(asked);
        const form = (problem?: string) =>
          sendPage(
            reply,
            problem ? 400 : 200,
            info.label,
            `<h1>${esc(info.label)}</h1>${was ? `<p>${esc(was.words)} <a href="${esc(was.url)}">${esc(was.link)}</a></p>` : ""}<p>To ${esc(info.merchantName)}. Choose an amount from ${usd(info.custom!.minCents)} to ${usd(info.custom!.maxCents)}.</p>` +
              `<form method="get" action="/l/${esc(id)}"><label for="amount">Amount, dollars</label><input id="amount" name="amount" inputmode="decimal" autocomplete="off" required value="${esc(asked ?? (info.amountCents ? (info.amountCents / 100).toFixed(2) : ""))}"${problem ? ' aria-invalid="true" aria-describedby="err"' : ""}>` +
              (problem ? `<p id="err" class="err">${esc(problem)}</p>` : "") +
              `<button type="submit">Continue to payment</button></form>`,
          );
        if (cents === undefined) return form();
        if (!Number.isSafeInteger(cents) || cents < info.custom.minCents || cents > info.custom.maxCents) return form(`Enter an amount from ${usd(info.custom.minCents)} to ${usd(info.custom.maxCents)}.`);
        const r = await deps.engine.openLink(id, req.ip, cents);
        remember(reply, id, r.checkout_url);
        return reply.code(303).header("cache-control", "no-store").redirect(r.checkout_url, 303);
      }
      if (was && (req.query as { again?: string }).again === undefined) {
        // Still to pay: the same checkout again, not a second one. Paid: say so, and ask.
        if (!was.paid) return reply.code(303).header("cache-control", "no-store").redirect(was.url, 303);
        return sendPage(reply, 200, info.label, `<h1>${esc(was.words)}</h1><p>${esc(info.label)}, to ${esc(info.merchantName)}.</p><p><a href="${esc(was.url)}" style="color:inherit;font-weight:600">${esc(was.link)}</a></p><form method="get" action="/l/${esc(id)}"><input type="hidden" name="again" value="1"><button type="submit">Pay again</button></form>`);
      }
      const r = await deps.engine.openLink(id, req.ip);
      remember(reply, id, r.checkout_url);
      return reply.code(303).header("cache-control", "no-store").redirect(r.checkout_url, 303);
    } catch (e) {
      return sendPage(reply, e instanceof EngineError && e.code === "RATE_LIMITED" ? 429 : e instanceof EngineError && e.code === "SESSION_CLOSED" ? 410 : 404, "Payment link", `<h1>Can't open this</h1><p>${linkProblem(e)}</p>`);
    }
  });

  type Option = ReturnType<typeof checkoutOptions>[number];
  /** The price and address as the page shows them. */
  const quoteOut = async (v: CheckoutView, opt: Option, mode: "wallet" | "deposit") => {
    const q = v.quote!;
    const price = await deps.prices.price(opt.symbol).catch(() => ({ ok: false as const }));
    const settlement = settlementAsset(v.settlement.chain, v.settlement.symbol);
    const direct = isSameToken({ chain: opt.chain, address: opt.address }, settlement);
    return {
      id: `${v.id}:${q.expiresAt}`,
      option: opt,
      mode,
      payAmount: q.payAmount,
      unitPriceMicroUsd: price.ok ? price.microUsd.toString() : opt.stable ? "1000000" : "0",
      direct,
      bufferBps: direct || (mode === "deposit" && opt.stable) ? 0 : deps.slippageBps,
      expiresAt: new Date(q.expiresAt).getTime(),
      ...(q.depositAddress ? { depositAddress: q.depositAddress, uri: q.uri ?? null, addressExpiresAt: q.addressExpiresAt ? new Date(q.addressExpiresAt).getTime() : null } : {}),
    };
  };
  /**
   * Where a customer left off. Phones reload a page while its owner is away in a wallet app: coming back must show
   * the same address or the receipt, never the first screen, or they would pay again.
   */
  const resume = async (v: CheckoutView) => {
    if (v.state === "open") return {};
    const progress = progressOf(v);
    const q = v.quote;
    if (!q || q.mode === "local") return progress.step === "awaiting" ? {} : { resume: { progress } };
    const listed = currentOptions().find((o) => o.chain === q.chain && o.address.toLowerCase() === q.token.toLowerCase());
    const opt: Option = listed ?? { id: `${q.chain}:${q.token}`, chain: q.chain, chainName: CHAINS[q.chain].name, address: q.token, symbol: q.symbol, name: q.symbol, decimals: q.decimals, stable: false, popular: false, modes: [q.mode] };
    return { resume: { progress, quote: await quoteOut(v, opt, q.mode) } };
  };

  app.get("/v1/checkout", async (req) => {
    const localMoney = await deps.local?.offered(checkoutToken(req));
    const card = await deps.cards?.offered(checkoutToken(req));
    const protect = await deps.hold?.offered(checkoutToken(req));
    const v = await deps.engine.checkout(checkoutToken(req));
    const allowed = v.merchant.networks;
    const only = v.merchant.onlyCoin ?? {};
    const options = (allowed ? currentOptions().filter((o) => allowed.includes(o.chain)) : currentOptions()).filter((o) => !only[o.chain] || o.address === only[o.chain]);
    const localRates = deps.localRates?.();
    const networks = [...new Set(options.map((o) => o.chain))].map((id) => ({ id, name: CHAINS[id].name, walletMode: deps.walletChains.includes(id), fee: FEE_LEVEL[id], etaSeconds: etaSeconds(id, confirmationsFor(id, v.amountCents)) }));
    return {
      id: v.id,
      merchantName: v.merchant.name,
      merchantDomain: v.merchant.domain,
      reference: v.reference,
      amountCents: v.amountCents,
      ...(v.feeCents !== undefined ? { feeCents: v.feeCents } : {}),
      settlement: { symbol: v.settlement.symbol, chainName: CHAINS[v.settlement.chain].name },
      networks,
      options,
      ...(v.merchant.domain ? { returnUrl: `https://${v.merchant.domain}/` } : {}),
      // Anything not live is a test checkout. The page says so; no real money can be sent to it.
      ...(deps.engine.livemode ? {} : { testMode: true }),
      ...(v.poweredBy ? { poweredBy: v.poweredBy } : {}),
      ...(v.poweredBy && v.receiptInvite ? { receiptInvite: true } : {}),
      // Emailed receipts: offered with the exact promise the customer agrees to.
      ...(v.receipts ? { receipts: { consent: RECEIPT_CONSENT, ...(v.receipt ? { requested: v.receipt } : {}) } } : {}),
      ...(v.payerDetails ? { payerDetails: v.payerDetails } : {}),
      ...(localRates ? { localRates } : {}),
      ...(localMoney ? { localMoney } : {}),
      ...(card ? { card } : {}),
      ...(protect ? { protect } : {}),
      ...(v.merchant.color ? { brandColor: v.merchant.color } : {}),
      ...(v.merchant.logo ? { merchantLogo: `/img/${v.merchant.logo}` } : {}),
      ...(await resume(v)),
    };
  });

  app.post("/v1/checkout/payer", { schema: { body: S.obj({ name: { type: "string", minLength: 1, maxLength: 100 }, country: { type: "string", minLength: 2, maxLength: 2 } }, ["name", "country"]) } }, async (req) => {
    const b = req.body as { name: string; country: string };
    const v = await deps.engine.setPayer(checkoutToken(req), b);
    return { payerDetails: v.payerDetails ?? "given" };
  });

  app.post("/v1/checkout/quote", { schema: { body: S.obj({ option_id: { type: "string", maxLength: 120 }, mode: { type: "string", enum: ["wallet", "deposit"] } }, ["option_id", "mode"]) } }, async (req) => {
    const token = checkoutToken(req);
    const { option_id, mode } = req.body as { option_id: string; mode: "wallet" | "deposit" };
    const opt = currentOptions().find((o) => o.id === option_id);
    if (!opt || !opt.modes.includes(mode)) throw new EngineError("QUOTE_REFUSED", "That token isn't available this way. Try another.");
    const v = await deps.engine.quote(token, { chain: opt.chain, token: opt.address, mode });
    return quoteOut(v, opt, mode);
  });

  app.post("/v1/checkout/pay-tx", async (req) => {
    const token = checkoutToken(req);
    if (!deps.walletTx) throw new EngineError("QUOTE_REFUSED", "Paying from a connected wallet isn't available yet. Send to an address instead.");
    return deps.walletTx(await deps.engine.walletPayment(token));
  });

  app.get("/v1/checkout/status", async (req) => {
    const token = checkoutToken(req);
    const v = await deps.engine.checkout(token);
    // Sent on another network than the one shown, and matched: the page says which, so nobody worries.
    return { state: v.state, progress: { ...progressOf(v), ...(v.movedFrom && v.quote ? { paidOn: { chain: v.quote.chain, chainName: CHAINS[v.quote.chain].name, symbol: v.quote.symbol } } : {}) } };
  });

  if (deps.local) app.register(localRoutes(deps.local, checkoutToken));
  if (deps.cards) app.register(cardRoutes(deps.cards, checkoutToken));
  if (deps.hold) app.register(holdRoutes(deps.hold, checkoutToken));

  /* ----- the customer's voice: reports and a rating ----- */
  app.post(
    "/v1/checkout/report",
    {
      schema: {
        body: S.obj(
          {
            category: { type: "string", enum: [...REPORT_CATEGORIES] },
            tx_hash: { type: "string", minLength: 10, maxLength: 100, pattern: "^[0-9A-Za-z]+$" },
            chain: S.chain,
            message: { type: "string", maxLength: 600 },
            contact: { type: "string", maxLength: 120 },
            ask_person: { type: "boolean" },
          },
          ["category"],
        ),
      },
    },
    async (req) => {
      const b = req.body as { category: ReportCategory; tx_hash?: string; chain?: ChainId; message?: string; contact?: string; ask_person?: boolean };
      return deps.engine.reportIssue(checkoutToken(req), {
        category: b.category,
        ...(b.tx_hash ? { txHash: b.tx_hash } : {}),
        ...(b.chain ? { chain: b.chain } : {}),
        ...(b.message ? { message: b.message } : {}),
        ...(b.contact ? { contact: b.contact } : {}),
        ...(b.ask_person ? { askPerson: true } : {}),
      });
    },
  );
  app.post("/v1/checkout/receipt", { schema: { body: S.obj({ email: { type: "string", minLength: 3, maxLength: 120 }, consent: { type: "boolean", const: true }, lang: { type: "string", enum: [...CONSENT_LANGUAGES] } }, ["email", "consent"]) } }, async (req) => {
    const b = req.body as { email: string; consent: boolean; lang?: ConsentLanguage };
    const v = await deps.engine.requestReceipt(checkoutToken(req), { email: b.email, consent: b.consent, ...(b.lang ? { lang: b.lang } : {}) });
    return { receipt: v.receipt ?? null };
  });
  app.post("/v1/checkout/proof", async (req) => deps.engine.proofLink(checkoutToken(req)));
  app.post("/v1/checkout/feedback", { schema: { body: S.obj({ rating: { type: "integer", minimum: 1, maximum: 5 }, comment: { type: "string", maxLength: 500 } }, ["rating"]) } }, async (req) => {
    const b = req.body as { rating: number; comment?: string };
    return deps.engine.leaveFeedback(checkoutToken(req), { rating: b.rating, ...(b.comment ? { comment: b.comment } : {}) });
  });

  /* ----- the checkout page itself ----- */
  if (deps.checkoutDist) {
    const dist = deps.checkoutDist;
    // Checkout links are <checkout origin>/?session=…, and on a shared host that is this server's root, so both paths serve the page.
    const checkoutPage = async (req: FastifyRequest, reply: FastifyReply) => {
      const q = req.query as { session?: unknown };
      const demo = q.session === DEMO_SESSION && deps.siteOrigin;
      const origins = demo ? [deps.siteOrigin as string] : typeof q.session === "string" ? await deps.engine.embedOrigins(q.session) : [];
      const html = await readFile(join(dist, "index.html"), "utf8").catch(() => null);
      if (!html) return reply.code(503).send({ error: { code: "UNAVAILABLE", message: "checkout not built" } });
      reply
        .header(
          "content-security-policy",
          [
            "default-src 'self'",
            "script-src 'self'",
            "style-src 'self'",
            "font-src 'self'",
            "img-src 'self' data:",
            "connect-src 'self'",
            "base-uri 'none'",
            "form-action 'none'",
            "object-src 'none'",
            // Only this merchant's own pages may embed its checkout: no clickjacking.
            `frame-ancestors ${origins.length ? origins.join(" ") : "'none'"}`,
          ].join("; "),
        )
        .header("cache-control", "no-store")
        .header("cross-origin-resource-policy", "same-origin")
        .header("referrer-policy", "strict-origin")
        .type("text/html; charset=utf-8");
      // Older browsers without frame-ancestors: deny framing unless a merchant origin is registered.
      if (!origins.length) reply.header("x-frame-options", "DENY");
      return html;
    };
    app.get("/pay", checkoutPage);
    app.get("/", checkoutPage);
    app.get("/assets/:file", (req, reply) => sendBuilt(req, reply.header("content-security-policy", "default-src 'none'").header("cross-origin-resource-policy", "same-origin"), dist, "public, max-age=31536000, immutable"));
  }

  return app;
}

function timingEq(a: string, b: string) {
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export type { FastifyReply };
