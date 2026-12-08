/**
 * The abuse shield in front of sign-up, sign-in and recovery (M4).
 *
 * It decides cheaply, in memory, before any database or passkey work, so a
 * flood costs the attacker far more than it costs Recieve:
 *
 *  1. A request budget per network (IPv4 address, or IPv6 /64), in a bounded
 *     map that forgets the least recent network once full.
 *  2. A proof of work, asked only when it's needed: the network has failed
 *     recently, or has tried many different email addresses (credential
 *     stuffing), or failures are surging everywhere (many networks at once).
 *     The browser finds a number whose hash, with the challenge, starts with
 *     enough zero bits. It gets harder as failures grow. Checking an answer
 *     is one HMAC and one hash; each challenge works once, from the network it
 *     was given to, for two minutes. Handing out challenges has its own limit.
 *  3. During a surge, a browser that has signed in before (a signed "known
 *     device" cookie, no account in it) goes straight through, so the people
 *     who actually use Recieve aren't slowed by an attack on it. A mark that
 *     fails three times stops counting, so copying one to a botnet buys little.
 *
 * Counts are per server, on purpose: every check here is local and instant.
 * The shared limits (FailureGuard in Postgres) still apply behind it. The
 * signing key is shared (derived from the data keys), so a challenge answered
 * at one server, or a device mark it gave, is good at the others; an answer
 * is single use per server, so with N servers it can be spent at most N times.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { BoundedMap, clientKeys, take, type Bucket, type Limit } from "@recieve/core";

export type ShieldConfig = {
  budget: Limit;
  challenges: Limit;
  distinctEmails: number;
  surgePerMinute: number;
  baseBits: number;
  maxBits: number;
  challengeMs: number;
  deviceMs: number;
  networks: number;
};

export const SHIELD: Readonly<ShieldConfig> = {
  /** Requests to the guarded routes per network. */
  budget: { burst: 30, perSecond: 0.5 },
  /** Challenges handed out per network. */
  challenges: { burst: 10, perSecond: 0.2 },
  /** Distinct email addresses one network may try in an hour before it must do work. */
  distinctEmails: 5,
  /** Failures across every network in a minute that count as a surge. */
  surgePerMinute: 200,
  /** Work: base difficulty in zero bits, two more per further failure, at most. */
  baseBits: 16,
  maxBits: 20,
  challengeMs: 2 * 60_000,
  deviceMs: 90 * 24 * 60 * 60_000,
  /** Networks remembered at once. */
  networks: 100_000,
};

export type ShieldVerdict = { ok: true; proven?: number } | { ok: false; status: number; code: string; message: string; retryAfterMs?: number; challenge?: string; bits?: number };

type NetState = { bucket?: Bucket; issue?: Bucket; failures: number; lastFailure: number; emails?: Set<string>; emailsSince: number };

/** Leading zero bits of a digest. */
export function zeroBits(d: Buffer): number {
  let n = 0;
  for (const byte of d) {
    if (byte === 0) {
      n += 8;
      continue;
    }
    return n + Math.clz32(byte) - 24;
  }
  return n;
}

/** What the browser does: the smallest number whose hash with the challenge has `bits` zero bits. For tests and tools. */
export function solveWork(challenge: string, bits: number): string {
  for (let i = 0; ; i++) if (zeroBits(createHash("sha256").update(`${challenge}:${i}`).digest()) >= bits) return String(i);
}

export class Shield {
  private readonly nets: BoundedMap<string, NetState>;
  private readonly used: BoundedMap<string, number>;
  /** Failures per known-device mark: a mark copied to many machines stops counting once it fails. */
  private readonly markFailures: BoundedMap<string, number>;
  private readonly secret: Buffer;
  /** Challenge nonces: unique per server (a random start, then a count); the MAC is what makes them unforgeable. */
  private readonly boot = randomBytes(9).toString("base64url");
  private seq = 0;
  /** Failures everywhere, per minute: [minute, count]. */
  private surge: [number, number] = [0, 0];

  constructor(
    private readonly now: () => number = Date.now,
    secret: Buffer = randomBytes(32),
    private readonly cfg: Readonly<ShieldConfig> = SHIELD,
    private readonly hooks: { surge?: (failuresPerMinute: number) => void } = {},
  ) {
    this.secret = secret;
    this.nets = new BoundedMap(cfg.networks);
    this.used = new BoundedMap(cfg.networks);
    this.markFailures = new BoundedMap(cfg.networks);
  }

  private netOf(ip: string): string {
    return clientKeys(ip)[0]!.key;
  }
  private state(net: string): NetState {
    let s = this.nets.get(net);
    if (!s) this.nets.set(net, (s = { failures: 0, lastFailure: 0, emailsSince: this.now() }));
    return s;
  }
  private mac(...parts: (string | number)[]): string {
    return createHmac("sha256", this.secret).update(parts.join("|")).digest("base64url");
  }

  surging(): boolean {
    const minute = Math.floor(this.now() / 60_000);
    // This minute's count, or last minute's while this one is young.
    return (this.surge[0] === minute || this.surge[0] === minute - 1) && this.surge[1] >= this.cfg.surgePerMinute;
  }

  /** Step 1, before the body is read: the network's request budget. */
  admit(ip: string): ShieldVerdict {
    const s = this.state(this.netOf(ip));
    const t = take(s.bucket, this.cfg.budget, this.now());
    s.bucket = t.bucket;
    return t.allowed ? { ok: true } : { ok: false, status: 429, code: "RATE_LIMITED", message: "Too many tries from here. Wait a moment and try again.", retryAfterMs: t.retryAfterMs };
  }

  /** How much work this network owes now, in zero bits; 0 for none. */
  owed(ip: string, knownDevice: boolean): number {
    return this.owedBy(this.netOf(ip), knownDevice);
  }
  private owedBy(net: string, knownDevice: boolean): number {
    const s = this.state(net);
    // Failures fade an hour after the last one.
    if (s.failures && this.now() - s.lastFailure > 60 * 60_000) s.failures = 0;
    if (s.emails && this.now() - s.emailsSince > 60 * 60_000) {
      delete s.emails;
      s.emailsSince = this.now();
    }
    let bits = 0;
    if (s.failures >= 3) bits = Math.min(this.cfg.maxBits, this.cfg.baseBits + 2 * (s.failures - 3));
    if ((s.emails?.size ?? 0) > this.cfg.distinctEmails) bits = Math.max(bits, this.cfg.baseBits + 2);
    if (this.surging() && !knownDevice) bits = Math.max(bits, this.cfg.baseBits);
    return bits;
  }

  /** Notes the email address a request is about, as a keyed hash in a capped set. */
  note(ip: string, email: string): void {
    const s = this.state(this.netOf(ip));
    if (!s.emails) {
      s.emails = new Set();
      s.emailsSince = this.now();
    }
    if (s.emails.size < 1000) s.emails.add(this.mac("email", email.toLowerCase()).slice(0, 16));
  }

  /**
   * Step 2: is work owed, and has it been done? Runs before the body is read,
   * so a turned-away request costs almost nothing. `have` is work this request
   * already proved (its answer is spent once checked); the result says how
   * much it has proved now.
   */
  gate(ip: string, opts: { work?: string; knownDevice: boolean; have?: number }): ShieldVerdict {
    const net = this.netOf(ip);
    const s = this.state(net);
    const have = opts.have ?? 0;
    const bits = this.owedBy(net, opts.knownDevice);
    if (bits <= have) return { ok: true, proven: have };
    const proven = opts.work ? this.validWork(net, opts.work, bits) : 0;
    if (proven) return { ok: true, proven };
    const t = take(s.issue, this.cfg.challenges, this.now());
    s.issue = t.bucket;
    if (!t.allowed) return { ok: false, status: 429, code: "RATE_LIMITED", message: "Too many tries from here. Wait a moment and try again.", retryAfterMs: t.retryAfterMs };
    return { ok: false, status: 428, code: "CHALLENGE_REQUIRED", message: "Your browser needs a moment to confirm you're a person.", challenge: this.challenge(net, bits), bits };
  }

  /** Both steps at once: the email noted, then the gate. */
  check(ip: string, opts: { work?: string; knownDevice: boolean; email?: string }): ShieldVerdict {
    if (opts.email) this.note(ip, opts.email);
    return this.gate(ip, opts);
  }

  private challenge(net: string, bits: number): string {
    const exp = this.now() + this.cfg.challengeMs;
    const nonce = `${this.boot}${(this.seq++).toString(36)}`;
    return `${exp}.${bits}.${nonce}.${this.mac("challenge", exp, bits, nonce, net)}`;
  }

  /** "<challenge>:<answer>". Right network, unexpired, unused, hard enough. The bits it proves, or 0. */
  private validWork(net: string, work: string, need: number): number {
    if (work.length > 200) return 0;
    const cut = work.lastIndexOf(":");
    const challenge = work.slice(0, cut);
    const answer = work.slice(cut + 1);
    const [exp, bits, nonce, sig] = challenge.split(".");
    if (!exp || !bits || !nonce || !sig || !/^\d{1,2}$/.test(bits) || !/^\d{1,12}$/.test(answer)) return 0;
    const want = Buffer.from(this.mac("challenge", exp, bits, nonce, net));
    const got = Buffer.from(sig);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return 0;
    if (Number(exp) < this.now() || Number(bits) < need) return 0;
    if (this.used.get(nonce) !== undefined) return 0;
    if (zeroBits(createHash("sha256").update(`${challenge}:${answer}`).digest()) < Number(bits)) return 0;
    this.used.set(nonce, Number(exp));
    return Number(bits);
  }

  /** A guarded request failed (a wrong code, a refused passkey), from a browser with this mark if it had one. */
  failed(ip: string, mark?: string): void {
    const id = mark && this.knownDevice(mark) ? mark.split(".")[1] : undefined;
    if (id) this.markFailures.set(id, (this.markFailures.get(id) ?? 0) + 1);
    const s = this.state(this.netOf(ip));
    s.failures++;
    s.lastFailure = this.now();
    const minute = Math.floor(this.now() / 60_000);
    this.surge = this.surge[0] === minute ? [minute, this.surge[1] + 1] : [minute, 1];
    if (this.surge[1] === this.cfg.surgePerMinute) this.hooks.surge?.(this.surge[1]);
  }

  /** A sign-in worked: this network's failures are forgiven. */
  succeeded(ip: string): void {
    const s = this.state(this.netOf(ip));
    s.failures = 0;
  }

  /** A signed "known device" mark for the browser: random, with no account or address in it. */
  deviceMark(): string {
    const exp = this.now() + this.cfg.deviceMs;
    const id = randomBytes(12).toString("base64url");
    return `${exp}.${id}.${this.mac("device", exp, id)}`;
  }
  knownDevice(mark: string | undefined): boolean {
    const [exp, id, sig] = (mark ?? "").split(".");
    if (!exp || !id || !sig || !/^\d{1,15}$/.test(exp) || Number(exp) < this.now()) return false;
    const want = Buffer.from(this.mac("device", exp, id));
    const got = Buffer.from(sig);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return false;
    return (this.markFailures.get(id) ?? 0) < 3;
  }
}
