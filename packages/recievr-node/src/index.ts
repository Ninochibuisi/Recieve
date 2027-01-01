/**
 * Recievr for your server. One file, no dependencies (Node 18+, Bun, Deno,
 * edge runtimes with fetch and Web Crypto all work).
 *
 *   const recievr = new Recievr({ apiKey: process.env.RECIEVR_API_KEY! });
 *   const checkout = await recievr.sessions.create({ amountCents: 4900, reference: order.id });
 *   redirect(checkout.checkoutUrl);
 *
 *   // webhook route: verify the raw body before trusting anything in it
 *   const event = await recievr.webhooks.verify(rawBody, req.headers["recievr-signature"], process.env.RECIEVR_WEBHOOK_SECRET!);
 *
 * Keep the API key and webhook secret on the server. Never ship them to a browser.
 */

export type SessionState =
  | "open"
  | "awaiting_payment"
  | "confirming"
  | "paid"
  | "converting"
  | "forwarding"
  | "settled"
  | "underpaid"
  | "expired"
  | "held"
  | "refunded"
  | "failed";

export type CheckoutSession = { id: string; checkoutUrl: string; clientToken: string; expiresAt: string };

export type Session = {
  id: string;
  state: SessionState;
  amountCents: number;
  reference: string;
  createdAt: string;
  expiresAt: string;
  /** What the customer paid with, once they picked. */
  paidWith: { chain: string; symbol: string; amount: string } | null;
  payment: Record<string, unknown> | null;
};

export type PayoutStatus = "pending_approval" | "queued" | "sent" | "confirmed" | "failed" | "cancelled";
export type Payout = { id: string; status: PayoutStatus; chain: string; symbol: string; to: string; amount: string; amountCents: number; reference: string; hashes: string[]; createdAt: string; failure?: string };
export type Destination = { id: string; chain: string; symbol: string; address: string; label?: string; usableFrom?: string };
export type Balance = { chain: string; token: string; symbol: string; available: string; reserved: string };

export type WebhookEventType =
  | "checkout.session.completed"
  | "checkout.session.expired"
  | "checkout.session.payment_detected"
  | "checkout.session.underpaid"
  | "checkout.session.held"
  | "checkout.session.issue_reported"
  | "checkout.session.refund_due"
  | "checkout.session.refunded"
  | "checkout.session.disputed"
  | "checkout.session.protected"
  | "payout.settled"
  | "payout.sent"
  | "payout.failed"
  | "balance.credited";
export type WebhookEvent = { id: string; type: WebhookEventType; created: number; livemode: boolean; data: Record<string, unknown> };

/** Every failure from the API, with a stable code to branch on. */
export class RecievrError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "RecievrError";
  }
}

export type RecievrOptions = {
  apiKey: string;
  /** The Recievr API. Defaults to https://pay.recievr.com; set it only for your own server. */
  baseUrl?: string;
  timeoutMs?: number;
  /** Retries for network errors, 429 and 5xx. Writes are safe to retry: each carries an idempotency key. */
  maxRetries?: number;
  fetch?: typeof fetch;
};

/** What `test.simulate` can play out. */
export const SIMULATED_OUTCOMES = ["paid", "underpaid", "overpaid", "expired", "reorged", "held", "wrong_network"] as const;
export type SimulatedOutcome = (typeof SIMULATED_OUTCOMES)[number];

function toSession(r: Record<string, unknown>): Session {
  return { id: r.id as string, state: r.state as SessionState, amountCents: r.amount_cents as number, reference: r.reference as string, createdAt: r.created_at as string, expiresAt: r.expires_at as string, paidWith: (r.paid_with as Session["paidWith"]) ?? null, payment: (r.payment as Session["payment"]) ?? null };
}

export const DEFAULT_BASE_URL = "https://pay.recievr.com";

const KEY = /^rcsk_(live|test)_[A-Za-z0-9]{12}_[A-Za-z0-9_-]{43}$/;

export class Recievr {
  private readonly base: string;
  private readonly key: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly f: typeof fetch;

  constructor(opts: RecievrOptions) {
    if (!KEY.test(opts.apiKey)) throw new TypeError("that isn't a Recievr secret key (rcsk_...)");
    if (typeof (globalThis as { document?: unknown }).document !== "undefined") throw new Error("@recievr/node runs on your server. Never put the secret key in a browser.");
    const u = new URL(opts.baseUrl ?? DEFAULT_BASE_URL);
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
    if (u.protocol !== "https:" && !(local && u.protocol === "http:")) throw new TypeError("baseUrl must be https (http only for localhost)");
    this.base = u.origin;
    this.key = opts.apiKey;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.maxRetries = opts.maxRetries ?? 2;
    this.f = opts.fetch ?? fetch;
  }

  /** test or live, from the key itself. */
  get mode(): "test" | "live" {
    return KEY.exec(this.key)?.[1] as "test" | "live";
  }

  private async req<T>(method: "GET" | "POST", path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    const h: Record<string, string> = { authorization: `Bearer ${this.key}`, accept: "application/json", "user-agent": "recievr-node/0.1", ...headers };
    if (body !== undefined) h["content-type"] = "application/json";
    let attempt = 0;
    for (;;) {
      let res: Response;
      try {
        res = await this.f(`${this.base}${path}`, { method, headers: h, body: body === undefined ? null : JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(this.timeoutMs) });
      } catch (err) {
        if (attempt++ < this.maxRetries) {
          await sleep(backoff(attempt));
          continue;
        }
        throw new RecievrError("NETWORK", `couldn't reach Recievr: ${(err as Error).message}`, 0);
      }
      const text = await res.text();
      let json: unknown = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        /* not JSON */
      }
      if (res.ok) return json as T;
      const e = (json as { error?: { code?: string; message?: string } } | null)?.error;
      const retryAfter = Number(res.headers.get("retry-after")) * 1000 || undefined;
      if ((res.status === 429 || res.status >= 500) && attempt++ < this.maxRetries) {
        await sleep(retryAfter ?? backoff(attempt));
        continue;
      }
      throw new RecievrError(e?.code ?? `HTTP_${res.status}`, e?.message ?? res.statusText, res.status, retryAfter);
    }
  }

  readonly sessions = {
    /**
     * Starts a checkout. Use your order id as `reference`. Retries inside one
     * call are always safe; to also make your own retries safe (a crash
     * between calling and saving), pass a stable `idempotencyKey` you store.
     */
    create: async (p: { amountCents: number; reference: string; idempotencyKey?: string; /** Your customer, so their payments and refunds show together in the dashboard. */ customer?: { id?: string; email?: string; name?: string } }): Promise<CheckoutSession> => {
      if (!Number.isSafeInteger(p.amountCents) || p.amountCents < 100) throw new TypeError("amountCents must be a whole number of cents, at least 100");
      const r = await this.req<{ id: string; checkout_url: string; client_token: string; expires_at: string }>(
        "POST",
        "/v1/sessions",
        { amount_cents: p.amountCents, reference: p.reference, ...(p.customer ? { customer: p.customer } : {}) },
        { "idempotency-key": p.idempotencyKey ?? `sdk-${crypto.randomUUID()}` },
      );
      return { id: r.id, checkoutUrl: r.checkout_url, clientToken: r.client_token, expiresAt: r.expires_at };
    },
    /** The current state. Fulfil orders from the webhook, or from this when it says `settled`. */
    retrieve: async (id: string): Promise<Session> => {
      return toSession(await this.req<Record<string, unknown>>("GET", `/v1/sessions/${encodeURIComponent(id)}`));
    },
  };

  /**
   * Test mode only. Plays a made-up payment through the real checkout path,
   * so your webhook handler gets the same events a real payment sends.
   * Throws before sending anything if this client holds a live key.
   *
   *   const s = await recievr.test.simulate(checkout.id, "paid"); // s.state === "settled"
   */
  readonly test = {
    simulate: async (id: string, outcome: SimulatedOutcome): Promise<Session> => {
      if (this.mode !== "test") throw new RecievrError("TEST_ONLY", "simulations take a test key (rcsk_test_...)", 0);
      if (!SIMULATED_OUTCOMES.includes(outcome)) throw new TypeError(`outcome must be one of ${SIMULATED_OUTCOMES.join(", ")}`);
      return toSession(await this.req<Record<string, unknown>>("POST", `/v1/test/sessions/${encodeURIComponent(id)}/simulate`, { outcome }));
    },
  };

  readonly balance = {
    retrieve: async (): Promise<Balance[]> => (await this.req<{ data: Balance[] }>("GET", "/v1/balance")).data,
    /** An address of yours to fund payouts from. Money sent here is credited after it's final on chain. */
    topUpAddress: (chain: string) => this.req<{ chain: string; address: string }>("POST", "/v1/top-up-addresses", { chain }),
  };

  readonly destinations = {
    /** New destinations can be paid 24 hours after they're added. */
    create: (p: { chain: string; symbol: "USDC" | "USDT"; address: string; label?: string }) => this.req<Destination>("POST", "/v1/payout-destinations", p),
    list: async (): Promise<Destination[]> => (await this.req<{ data: Destination[] }>("GET", "/v1/payout-destinations")).data,
  };

  readonly payouts = {
    /** `amount` is a decimal string in the token, e.g. "250.00". Large payouts wait for `approve`. */
    create: (p: { destinationId: string; amount: string; reference: string; idempotencyKey?: string }) =>
      this.req<Payout>("POST", "/v1/payouts", { destination_id: p.destinationId, amount: p.amount, reference: p.reference }, { "idempotency-key": p.idempotencyKey ?? `sdk-${crypto.randomUUID()}` }),
    retrieve: (id: string) => this.req<Payout>("GET", `/v1/payouts/${encodeURIComponent(id)}`),
    /** The approval key is separate from the API key; keep it somewhere else (a person, or a different secret store). */
    approve: (id: string, approvalKey: string) => this.req<Payout>("POST", `/v1/payouts/${encodeURIComponent(id)}/approve`, undefined, { "x-approval-key": approvalKey }),
    cancel: (id: string) => this.req<Payout>("POST", `/v1/payouts/${encodeURIComponent(id)}/cancel`),
  };

  readonly webhooks = {
    /**
     * Checks a delivery and returns the event. Pass the raw body exactly as
     * received (before JSON parsing) and the `recievr-signature` header.
     * Several secrets may be given while rotating. Deliveries are at least
     * once: de-duplicate on `event.id`.
     */
    verify: (rawBody: string | Uint8Array, signature: string | string[] | null | undefined, secrets: string | string[], toleranceSeconds = 300): Promise<WebhookEvent> =>
      verifyWebhook(rawBody, signature, secrets, toleranceSeconds),
  };
}

/** Same as `recievr.webhooks.verify`, without a client. */
export async function verifyWebhook(rawBody: string | Uint8Array, signature: string | string[] | null | undefined, secrets: string | string[], toleranceSeconds = 300, now = Date.now()): Promise<WebhookEvent> {
  const header = Array.isArray(signature) ? signature[0] : signature;
  const body = typeof rawBody === "string" ? rawBody : new TextDecoder().decode(rawBody);
  if (!header) throw new RecievrError("WEBHOOK_UNSIGNED", "no recievr-signature header", 400);
  let t: number | undefined;
  const sigs: string[] = [];
  for (const part of header.split(",")) {
    const [k, v] = part.trim().split("=", 2);
    if (k === "t" && v && /^\d{1,12}$/.test(v)) t = Number(v);
    else if (k === "v1" && v && /^[0-9a-f]{64}$/.test(v)) sigs.push(v);
  }
  if (t === undefined || sigs.length === 0) throw new RecievrError("WEBHOOK_MALFORMED", "signature header is malformed", 400);
  if (Math.abs(now / 1000 - t) > toleranceSeconds) throw new RecievrError("WEBHOOK_STALE", "delivery is too old (replay?)", 400);
  for (const secret of Array.isArray(secrets) ? secrets : [secrets]) {
    const expected = await hmacHex(secret, `${t}.${body}`);
    if (sigs.some((s) => constantTimeEqual(s, expected))) {
      const event = JSON.parse(body) as WebhookEvent;
      if (typeof event?.id !== "string" || typeof event?.type !== "string") throw new RecievrError("WEBHOOK_MALFORMED", "not a Recievr event", 400);
      return event;
    }
  }
  throw new RecievrError("WEBHOOK_BAD_SIGNATURE", "signature doesn't match", 400);
}

async function hmacHex(secret: string, msg: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.min(ms, 10_000)));
const backoff = (attempt: number) => 300 * 2 ** (attempt - 1) + Math.floor(Math.random() * 200);

export default Recievr;
