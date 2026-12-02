/**
 * The owner's sign-in for the dashboard, and the record of what was done.
 *
 *  - Password (random, 24 words' worth of entropy, made by the CLI) hashed
 *    with scrypt, plus an authenticator app code (TOTP, RFC 6238). Both are
 *    needed every sign-in; a code can't be used twice.
 *  - Changes involving money or keys ask for a fresh code again (step-up),
 *    so a stolen session cookie alone can't redirect funds or take keys.
 *  - Sign-in attempts are limited per address and overall; a burst of
 *    failures locks sign-in for everyone for 15 minutes.
 *  - Sessions live in memory (a restart signs everyone out), expire after
 *    30 idle minutes or 12 hours, and are stored only as hashes.
 *  - Every owner action is written to an encrypted activity log.
 */
import { createHash, createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { Sealer, SqlClient } from "@covanto/engine";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: object) => Promise<Buffer>;
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

/* ---------- TOTP ---------- */

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function base32(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of buf) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
export function unbase32(s: string): Buffer {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const c of s.replace(/=+$/, "").toUpperCase()) {
    const i = B32.indexOf(c);
    if (i < 0) throw new Error("bad base32");
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function totp(secret: Buffer, step: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac("sha1", secret).update(msg).digest();
  const o = (h[h.length - 1] as number) & 15;
  const n = (h.readUInt32BE(o) & 0x7fffffff) % 1_000_000;
  return n.toString().padStart(6, "0");
}

/** The step a code matches (current, or one either side for clock drift), or null. */
export function matchTotp(secret: Buffer, code: string, nowMs: number): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const step = Math.floor(nowMs / 30_000);
  for (const s of [step, step - 1, step + 1]) {
    const expect = Buffer.from(totp(secret, s));
    if (timingSafeEqual(expect, Buffer.from(code))) return s;
  }
  return null;
}

/* ---------- storage ---------- */

type OwnerRecord = { salt: string; hash: string; totp: string; lastStep: number; createdAt: string };
export type AuditEntry = { at: string; action: string; project?: string; detail?: string; ip: string };

export class OwnerStore {
  constructor(
    private readonly db: SqlClient,
    private readonly sealer: Sealer,
  ) {}
  async migrate() {
    await this.db.query(`create table if not exists covanto_owner (id text primary key, sealed text not null)`);
    await this.db.query(`create table if not exists covanto_audit (n bigserial primary key, sealed text not null)`);
  }
  async get(): Promise<OwnerRecord | null> {
    const r = await this.db.query<{ sealed: string }>(`select sealed from covanto_owner where id = 'owner'`);
    return r.rows[0] ? (JSON.parse(this.sealer.open(r.rows[0].sealed)) as OwnerRecord) : null;
  }
  async put(rec: OwnerRecord) {
    await this.db.query(`insert into covanto_owner (id, sealed) values ('owner', $1) on conflict (id) do update set sealed = excluded.sealed`, [this.sealer.seal(JSON.stringify(rec))]);
  }
  async audit(e: AuditEntry) {
    await this.db.query(`insert into covanto_audit (sealed) values ($1)`, [this.sealer.seal(JSON.stringify(e))]);
  }
  async recentAudit(limit = 200): Promise<AuditEntry[]> {
    const r = await this.db.query<{ sealed: string }>(`select sealed from covanto_audit order by n desc limit $1`, [limit]);
    return r.rows.map((x) => JSON.parse(this.sealer.open(x.sealed)) as AuditEntry);
  }
}

/** Creates (or replaces) the owner's sign-in. Returns what to show once. */
export async function setUpOwner(store: OwnerStore, now = new Date()): Promise<{ password: string; totpSecret: string; otpauth: string }> {
  const password = randomBytes(18).toString("base64url"); // 144 bits
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, 64, SCRYPT);
  const secret = randomBytes(20);
  await store.put({ salt: salt.toString("base64"), hash: hash.toString("base64"), totp: base32(secret), lastStep: 0, createdAt: now.toISOString() });
  const totpSecret = base32(secret);
  return { password, totpSecret, otpauth: `otpauth://totp/Covanto:owner?secret=${totpSecret}&issuer=Covanto&digits=6&period=30` };
}

/* ---------- sign-in and sessions ---------- */

const IDLE_MS = 30 * 60_000;
const MAX_MS = 12 * 60 * 60_000;
const WINDOW_MS = 15 * 60_000;

export class OwnerAuth {
  private sessions = new Map<string, { created: number; seen: number }>();
  private attempts = new Map<string, number[]>();
  private failures: number[] = [];
  private lockedUntil = 0;
  private readonly dummySalt = randomBytes(16);

  constructor(
    private readonly store: OwnerStore,
    private readonly clock: () => number = Date.now,
  ) {}

  /** null on success, or a plain reason. Same reason for wrong password and wrong code. */
  async signIn(ip: string, password: string, code: string): Promise<{ token: string } | { refused: string; retryAfterMs?: number }> {
    const now = this.clock();
    if (now < this.lockedUntil) return { refused: "Sign-in is locked for a few minutes after too many failed attempts.", retryAfterMs: this.lockedUntil - now };
    const mine = (this.attempts.get(ip) ?? []).filter((t) => now - t < WINDOW_MS);
    if (mine.length >= 5) return { refused: "Too many attempts from here. Try again in 15 minutes.", retryAfterMs: WINDOW_MS - (now - (mine[0] as number)) };
    mine.push(now);
    this.attempts.set(ip, mine);

    const rec = await this.store.get();
    // Always do the same work, so timing doesn't reveal whether an owner exists.
    const salt = rec ? Buffer.from(rec.salt, "base64") : this.dummySalt;
    const got = await scrypt(typeof password === "string" ? password.slice(0, 200) : "", salt, 64, SCRYPT);
    const okPassword = !!rec && timingSafeEqual(got, Buffer.from(rec.hash, "base64"));
    const step = rec ? matchTotp(unbase32(rec.totp), String(code), now) : null;
    if (!rec || !okPassword || step === null || step <= rec.lastStep) {
      this.failures = [...this.failures.filter((t) => now - t < WINDOW_MS), now];
      if (this.failures.length >= 20) this.lockedUntil = now + WINDOW_MS;
      return { refused: "That password and code don't match." };
    }
    await this.store.put({ ...rec, lastStep: step }); // a code works once
    this.attempts.delete(ip);
    const token = randomBytes(32).toString("base64url");
    this.sessions.set(hash(token), { created: now, seen: now });
    return { token };
  }

  /** True if the cookie is a live session; refreshes its idle timer. */
  check(token: string | undefined): boolean {
    if (!token || token.length > 100) return false;
    const k = hash(token);
    const s = this.sessions.get(k);
    const now = this.clock();
    if (!s || now - s.seen > IDLE_MS || now - s.created > MAX_MS) {
      this.sessions.delete(k);
      return false;
    }
    s.seen = now;
    return true;
  }

  signOut(token: string | undefined) {
    if (token) this.sessions.delete(hash(token));
  }

  /** A fresh authenticator code, for changes involving money or keys. */
  async stepUp(code: unknown): Promise<boolean> {
    const rec = await this.store.get();
    return !!rec && typeof code === "string" && matchTotp(unbase32(rec.totp), code, this.clock()) !== null;
  }
}

const hash = (t: string) => createHash("sha256").update(t).digest("hex");
