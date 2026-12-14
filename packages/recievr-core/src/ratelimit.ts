/**
 * Token-bucket rate limiting, as a pure function over stored state. Used per
 * API key, per checkout session and per client address, so quote scraping,
 * session spraying and brute force against tokens run out of room fast.
 */

export type Bucket = { tokens: number; updatedAt: number };

export type Limit = {
  /** Requests allowed in a burst. */
  burst: number;
  /** Tokens added back per second. */
  perSecond: number;
};

export type Take = { allowed: boolean; bucket: Bucket; retryAfterMs: number };

export function take(bucket: Bucket | undefined, limit: Limit, nowMs: number, cost = 1): Take {
  if (limit.burst <= 0 || limit.perSecond <= 0 || cost <= 0) throw new RangeError("invalid limit");
  const prev = bucket ?? { tokens: limit.burst, updatedAt: nowMs };
  const elapsed = Math.max(0, nowMs - prev.updatedAt) / 1000;
  const tokens = Math.min(limit.burst, prev.tokens + elapsed * limit.perSecond);
  if (tokens >= cost) return { allowed: true, bucket: { tokens: tokens - cost, updatedAt: nowMs }, retryAfterMs: 0 };
  return { allowed: false, bucket: { tokens, updatedAt: nowMs }, retryAfterMs: Math.ceil(((cost - tokens) / limit.perSecond) * 1000) };
}

export const LIMITS = Object.freeze({
  createSession: { burst: 50, perSecond: 5 } satisfies Limit,
  quote: { burst: 20, perSecond: 1 } satisfies Limit,
  checkoutRead: { burst: 60, perSecond: 2 } satisfies Limit,
  tokenCheck: { burst: 5, perSecond: 0.2 } satisfies Limit,
});

/* ---------- bounded memory ---------- */

/**
 * A Map that forgets its least recently used entry once full. Limiters keep
 * state per client; a plain Map grows without end under a flood, and clearing
 * it when full would also wipe the flooder's own limits.
 */
export class BoundedMap<K, V> {
  private readonly m = new Map<K, V>();
  constructor(readonly max: number) {
    if (!Number.isInteger(max) || max < 1) throw new RangeError("invalid size");
  }
  get size(): number {
    return this.m.size;
  }
  get(k: K): V | undefined {
    const v = this.m.get(k);
    if (v !== undefined) {
      this.m.delete(k);
      this.m.set(k, v);
    }
    return v;
  }
  set(k: K, v: V): this {
    this.m.delete(k);
    this.m.set(k, v);
    if (this.m.size > this.max) this.m.delete(this.m.keys().next().value as K);
    return this;
  }
  delete(k: K): boolean {
    return this.m.delete(k);
  }
}

/* ---------- who is asking ---------- */

export type ClientScope = "ip" | "v6/64" | "v6/56" | "v6/48";
export type ClientKey = { scope: ClientScope; key: string };

/** The 32 hex digits of an IPv6 address, or null. Accepts "::", an IPv4 tail and a zone. */
function ipv6Hex(input: string): string | null {
  let s = input.toLowerCase().replace(/%.*$/, "");
  if (!/^[0-9a-f:.]{2,45}$/.test(s)) return null;
  const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (v4) {
    const b = v4.slice(1).map(Number);
    if (b.some((x) => x > 255)) return null;
    s = s.slice(0, v4.index) + ((b[0]! << 8) | b[1]!).toString(16) + ":" + ((b[2]! << 8) | b[3]!).toString(16);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => g.padStart(4, "0")).join("");
}

/**
 * The keys a client is counted under. IPv4 counts per address. IPv6 counts per
 * /64, /56 and /48 at once, because one home line usually holds a whole /64
 * and an attacker can rotate through it; /56 behaves most like one IPv4 address
 * for abusers (Li et al., IMC 2020). IPv4 written as IPv6 counts as IPv4.
 */
export function clientKeys(ip: string): ClientKey[] {
  const raw = String(ip).trim();
  const v4 = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i.exec(raw);
  if (v4 && v4.slice(1).every((x) => Number(x) <= 255)) return [{ scope: "ip", key: `4:${v4.slice(1).map(Number).join(".")}` }];
  const hex = ipv6Hex(raw);
  if (!hex) return [{ scope: "ip", key: `?:${raw.slice(0, 64).toLowerCase()}` }];
  if (hex.startsWith("00000000000000000000ffff")) {
    const n = hex.slice(24);
    return [{ scope: "ip", key: `4:${[0, 2, 4, 6].map((i) => parseInt(n.slice(i, i + 2), 16)).join(".")}` }];
  }
  return [
    { scope: "v6/64", key: `6/64:${hex.slice(0, 16)}` },
    { scope: "v6/56", key: `6/56:${hex.slice(0, 14)}` },
    { scope: "v6/48", key: `6/48:${hex.slice(0, 12)}` },
  ];
}

/* ---------- escalating delays after failures ---------- */

export type FailureRule = {
  /** Failures allowed before any delay. */
  free: number;
  /** The first delay; each further failure doubles it. */
  baseMs: number;
  /** The longest delay. */
  maxMs: number;
  /** Quiet time after the last failure that forgets them all. Longer than maxMs. */
  windowMs: number;
};
export type FailureState = { count: number; last: number };

/** How long this key must wait before its next attempt (0 means go ahead). */
export function failureWait(state: FailureState | undefined, rule: FailureRule, nowMs: number): number {
  if (!state || nowMs - state.last >= rule.windowMs || state.count < rule.free) return 0;
  const delay = Math.min(rule.maxMs, rule.baseMs * 2 ** Math.min(30, state.count - rule.free));
  return Math.max(0, state.last + delay - nowMs);
}

/** The state after one more failure. */
export function recordFailure(state: FailureState | undefined, rule: FailureRule, nowMs: number): FailureState {
  const fresh = !state || nowMs - state.last >= rule.windowMs;
  return { count: fresh ? 1 : state.count + 1, last: nowMs };
}

const MINUTE = 60_000;
/**
 * Sign-in rules per scope. A few free tries, then 2 s, 4 s, 8 s ... up to 15
 * minutes; forgotten after an hour of quiet. Wider IPv6 prefixes get more room,
 * since many households can share them.
 */
export const SIGN_IN_RULES: Readonly<Record<ClientScope, FailureRule>> = Object.freeze({
  ip: { free: 5, baseMs: 2_000, maxMs: 15 * MINUTE, windowMs: 60 * MINUTE },
  "v6/64": { free: 5, baseMs: 2_000, maxMs: 15 * MINUTE, windowMs: 60 * MINUTE },
  "v6/56": { free: 20, baseMs: 2_000, maxMs: 15 * MINUTE, windowMs: 60 * MINUTE },
  "v6/48": { free: 80, baseMs: 2_000, maxMs: 15 * MINUTE, windowMs: 60 * MINUTE },
});

/**
 * Per-account rule for steps that include a short code someone could guess
 * from many addresses (an authenticator code in recovery). Never used for
 * passkey sign-in, so it can't be used to lock an owner out of signing in.
 */
export const GUESSABLE_CODE_RULE: FailureRule = Object.freeze({ free: 5, baseMs: 30_000, maxMs: 60 * MINUTE, windowMs: 6 * 60 * MINUTE });

/** Where failure counts live: this server's memory, or a store shared by every server. */
export interface FailureStore {
  get(key: string): Promise<FailureState | undefined>;
  /** Adds one failure atomically and returns the new state. */
  fail(key: string, rule: FailureRule, nowMs: number): Promise<FailureState>;
  clear(key: string): Promise<void>;
}

export class MemoryFailureStore implements FailureStore {
  private readonly m: BoundedMap<string, FailureState>;
  constructor(max = 100_000) {
    this.m = new BoundedMap(max);
  }
  async get(key: string) {
    return this.m.get(key);
  }
  async fail(key: string, rule: FailureRule, nowMs: number) {
    const next = recordFailure(this.m.get(key), rule, nowMs);
    this.m.set(key, next);
    return next;
  }
  async clear(key: string) {
    this.m.delete(key);
  }
}

/**
 * A shared store with this server's memory behind it. Every failure is also
 * counted locally, so if the shared store can't be reached the server keeps
 * limiting on what it has seen itself: it never fails open.
 */
export class FallbackFailureStore implements FailureStore {
  constructor(
    private readonly shared: FailureStore,
    private readonly local: FailureStore = new MemoryFailureStore(),
    private readonly onError: (e: unknown) => void = () => {},
  ) {}
  async get(key: string) {
    try {
      const s = await this.shared.get(key);
      const l = await this.local.get(key);
      return !s ? l : !l ? s : s.count >= l.count ? s : l;
    } catch (e) {
      this.onError(e);
      return this.local.get(key);
    }
  }
  async fail(key: string, rule: FailureRule, nowMs: number) {
    const l = await this.local.fail(key, rule, nowMs);
    try {
      return await this.shared.fail(key, rule, nowMs);
    } catch (e) {
      this.onError(e);
      return l;
    }
  }
  async clear(key: string) {
    await this.local.clear(key);
    try {
      await this.shared.clear(key);
    } catch (e) {
      this.onError(e);
    }
  }
}

/**
 * Escalating delays per source, never per account: an attacker can slow only
 * themselves, not lock a real owner out (OWASP warns lockouts become a denial
 * of service). Optional per-account keys are for steps with a guessable code.
 */
export class FailureGuard {
  constructor(
    private readonly store: FailureStore = new MemoryFailureStore(),
    private readonly rules: Readonly<Record<ClientScope, FailureRule>> = SIGN_IN_RULES,
    private readonly clock: () => number = Date.now,
  ) {}

  private keysFor(ip: string, account?: string): { key: string; rule: FailureRule }[] {
    const keys = clientKeys(ip).map((k) => ({ key: `src:${k.key}`, rule: this.rules[k.scope] }));
    if (account !== undefined) keys.push({ key: `acct:${account}`, rule: GUESSABLE_CODE_RULE });
    return keys;
  }

  /** Milliseconds this client must wait, or 0. */
  async wait(ip: string, account?: string): Promise<number> {
    const now = this.clock();
    let wait = 0;
    for (const { key, rule } of this.keysFor(ip, account)) wait = Math.max(wait, failureWait(await this.store.get(key), rule, now));
    return wait;
  }

  async failed(ip: string, account?: string): Promise<void> {
    const now = this.clock();
    for (const { key, rule } of this.keysFor(ip, account)) await this.store.fail(key, rule, now);
  }

  /** A success forgets the narrowest source and the account, not the wider prefixes. */
  async succeeded(ip: string, account?: string): Promise<void> {
    const keys = this.keysFor(ip, account);
    await this.store.clear(keys[0]!.key);
    if (account !== undefined) await this.store.clear(`acct:${account}`);
  }
}
