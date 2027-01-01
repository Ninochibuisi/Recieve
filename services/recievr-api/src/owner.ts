/**
 * Who can open the owner dashboard, and how.
 *
 *  - At most two owners, each known by an email address. Addresses are stored
 *    only inside encrypted records; the lookup column holds a keyed hash.
 *  - Sign-in is a passkey (Face ID, fingerprint, Windows Hello or a security
 *    key) with user verification. There is no password and no email link, so
 *    a stolen password list or a hacked inbox gets nobody in.
 *  - An owner is created on the server (`recievr owner add`), which prints a
 *    one-time link, valid 30 minutes, to register the first passkey.
 *  - Lost every device? Recovery needs the authenticator app code AND one of
 *    the printed recovery codes. It opens a limited session that can only
 *    register a new passkey, and every owner address is alerted.
 *  - Changes to keys, money or where money goes need a fresh passkey touch
 *    (a single-use proof, valid two minutes, bound to the session).
 *  - Changing the recovery address needs a passkey touch or an authenticator
 *    code; changing passkeys or recovery codes needs a passkey touch.
 *  - Failed attempts slow down the address they come from (IPv6 by /64, /56
 *    and /48), with delays that double up to 15 minutes. Nothing ever locks
 *    an account or sign-in as a whole, so an attacker can't lock owners out;
 *    a surge of failures alerts the owners instead. Recovery, which includes
 *    a 6-digit code, is also slowed per email across all addresses. Counts can
 *    live in Postgres so every server shares them. Sessions live in memory,
 *    are stored as hashes and end after 30 idle minutes or 12 hours.
 */
import type { Mail } from "./email.js";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import type { Sealer, SqlClient } from "@recievr/engine";
import { FailureGuard, MemoryFailureStore, SIGN_IN_RULES } from "@recievr/core";

export const MAX_OWNERS = 2;

/* ---------- TOTP (backup only) ---------- */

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

/* ---------- records ---------- */

export type Passkey = { id: string; publicKey: string; counter: number; transports?: string[]; name: string; createdAt: string; lastUsedAt: string | null; backedUp: boolean };
export type OwnerRecord = {
  id: string;
  email: string;
  recoveryEmail: string | null;
  /** WebAuthn user handle: random, never the email. */
  userHandle: string;
  passkeys: Passkey[];
  totp: string;
  totpLastStep: number;
  /** sha256 of each unused recovery code. */
  recoveryCodes: string[];
  enroll: { tokenHash: string; expiresAt: string } | null;
  createdAt: string;
};
export type AuditEntry = { at: string; action: string; by?: string; project?: string; detail?: string; ip: string };

export const normalizeEmail = (e: string) => e.trim().toLowerCase();
export const validEmail = (e: string) => e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

export class OwnerStore {
  constructor(
    private readonly db: SqlClient,
    private readonly sealer: Sealer,
  ) {}
  async migrate() {
    await this.db.query(`create table if not exists recievr_owners (id text primary key, email_tag text not null unique, sealed text not null)`);
    await this.db.query(`create table if not exists recievr_audit (n bigserial primary key, sealed text not null)`);
  }
  private tag(email: string) {
    return this.sealer.tag(`owner-email:${normalizeEmail(email)}`);
  }
  async list(): Promise<OwnerRecord[]> {
    const r = await this.db.query<{ id: string; email_tag: string; sealed: string }>(`select id, email_tag, sealed from recievr_owners order by id`);
    return r.rows.map((x) => JSON.parse(this.sealer.open(x.sealed, `owner:${x.id}:${x.email_tag}`)) as OwnerRecord);
  }
  async byEmail(email: string): Promise<OwnerRecord | null> {
    const r = await this.db.query<{ id: string; email_tag: string; sealed: string }>(`select id, email_tag, sealed from recievr_owners where email_tag = $1`, [this.tag(email)]);
    const row = r.rows[0];
    return row ? (JSON.parse(this.sealer.open(row.sealed, `owner:${row.id}:${row.email_tag}`)) as OwnerRecord) : null;
  }
  async byId(id: string): Promise<OwnerRecord | null> {
    const r = await this.db.query<{ email_tag: string; sealed: string }>(`select email_tag, sealed from recievr_owners where id = $1`, [id]);
    const row = r.rows[0];
    return row ? (JSON.parse(this.sealer.open(row.sealed, `owner:${id}:${row.email_tag}`)) as OwnerRecord) : null;
  }
  async put(rec: OwnerRecord) {
    await this.db.query(`insert into recievr_owners (id, email_tag, sealed) values ($1, $2, $3) on conflict (id) do update set email_tag = excluded.email_tag, sealed = excluded.sealed`, [rec.id, this.tag(rec.email), this.sealer.seal(JSON.stringify(rec), `owner:${rec.id}:${this.tag(rec.email)}`)]);
  }
  async remove(id: string) {
    await this.db.query(`delete from recievr_owners where id = $1`, [id]);
  }
  async audit(e: AuditEntry) {
    await this.db.query(`insert into recievr_audit (sealed) values ($1)`, [this.sealer.seal(JSON.stringify(e), "owner-audit")]);
  }
  async recentAudit(limit = 200): Promise<AuditEntry[]> {
    const r = await this.db.query<{ sealed: string }>(`select sealed from recievr_audit order by n desc limit $1`, [limit]);
    return r.rows.map((x) => JSON.parse(this.sealer.open(x.sealed, "owner-audit")) as AuditEntry);
  }
}

export const sha = (t: string) => createHash("sha256").update(t).digest("hex");
const ENROLL_MS = 30 * 60_000;

export function recoveryCodes(): { shown: string[]; stored: string[] } {
  const shown = Array.from({ length: 10 }, () => {
    const raw = base32(randomBytes(10)).toLowerCase(); // 80 bits, 16 chars
    return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`;
  });
  return { shown, stored: shown.map((c) => sha(c)) };
}
export const cleanRecoveryCode = (c: string) => c.trim().toLowerCase().replace(/[^a-z2-7]/g, "").replace(/^(.{4})(.{4})(.{4})(.{4})$/, "$1-$2-$3-$4");
const otpauthFor = (email: string, secret: string) => `otpauth://totp/Recievr:${encodeURIComponent(email)}?secret=${secret}&issuer=Recievr&digits=6&period=30`;

export type NewOwner = { owner: OwnerRecord; enrollToken: string; enrollExpiresAt: string; totpSecret: string; otpauth: string; recoveryCodes: string[] };

/** Adds an owner (server only). Returns what is shown once: the enrollment token, the backup authenticator key and the recovery codes. */
export async function addOwner(store: OwnerStore, emailIn: string, now = new Date()): Promise<NewOwner> {
  const email = normalizeEmail(emailIn);
  if (!validEmail(email)) throw new Error("that isn't an email address");
  const all = await store.list();
  if (all.some((o) => o.email === email)) throw new Error("that email is already an owner");
  if (all.length >= MAX_OWNERS) throw new Error(`there can be at most ${MAX_OWNERS} owners; remove one first`);
  const secret = base32(randomBytes(20));
  const codes = recoveryCodes();
  const enrollToken = randomBytes(32).toString("base64url");
  const enrollExpiresAt = new Date(now.getTime() + ENROLL_MS).toISOString();
  const owner: OwnerRecord = {
    id: `own_${randomBytes(9).toString("hex")}`,
    email,
    recoveryEmail: null,
    userHandle: randomBytes(32).toString("base64url"),
    passkeys: [],
    totp: secret,
    totpLastStep: 0,
    recoveryCodes: codes.stored,
    enroll: { tokenHash: sha(enrollToken), expiresAt: enrollExpiresAt },
    createdAt: now.toISOString(),
  };
  await store.put(owner);
  return { owner, enrollToken, enrollExpiresAt, totpSecret: secret, otpauth: otpauthFor(email, secret), recoveryCodes: codes.shown };
}

/** A fresh one-time link to register a passkey (server only). Replaces any earlier link. */
export async function newEnrollLink(store: OwnerStore, email: string, now = new Date()): Promise<{ enrollToken: string; enrollExpiresAt: string }> {
  const o = await store.byEmail(email);
  if (!o) throw new Error("no owner with that email");
  const enrollToken = randomBytes(32).toString("base64url");
  const enrollExpiresAt = new Date(now.getTime() + ENROLL_MS).toISOString();
  await store.put({ ...o, enroll: { tokenHash: sha(enrollToken), expiresAt: enrollExpiresAt } });
  return { enrollToken, enrollExpiresAt };
}

/** New backup authenticator key and recovery codes (server only). The old ones stop working. */
export async function resetBackup(store: OwnerStore, email: string): Promise<{ totpSecret: string; otpauth: string; recoveryCodes: string[] }> {
  const o = await store.byEmail(email);
  if (!o) throw new Error("no owner with that email");
  const secret = base32(randomBytes(20));
  const codes = recoveryCodes();
  await store.put({ ...o, totp: secret, totpLastStep: 0, recoveryCodes: codes.stored });
  return { totpSecret: secret, otpauth: otpauthFor(o.email, secret), recoveryCodes: codes.shown };
}

/* ---------- alerts ---------- */

export interface Notifier {
  /** `mail` sets the HTML layout; without it the layout is built from the subject and text. */
  send(to: string[], subject: string, text: string, mail?: Mail): Promise<void>;
}
export const NO_ALERTS: Notifier = { send: async () => {} };

/* ---------- sign-in, sessions, proofs ---------- */

/** "a few seconds", "2 minutes": a wait in words for the person waiting. */
export function waitWords(ms: number): string {
  const s = Math.ceil(ms / 1000);
  if (s < 10) return "a few seconds";
  if (s < 60) return `${s} seconds`;
  const m = Math.ceil(s / 60);
  return m === 1 ? "a minute" : `${m} minutes`;
}

const IDLE_MS = 30 * 60_000;
const MAX_MS = 12 * 60 * 60_000;
const RECOVERY_MS = 15 * 60_000;
const SURGE_WINDOW_MS = 15 * 60_000;
const SURGE_FAILURES = 20;
const SURGE_ALERT_EVERY_MS = 60 * 60_000;
const FLOW_MS = 3 * 60_000;
const PROOF_MS = 2 * 60_000;
const MAX_FLOWS = 2_000;

export type SessionKind = "full" | "recovery";
export type OwnerSession = { ownerId: string; email: string; kind: SessionKind; created: number; seen: number };
type Flow = { challenge: string; purpose: "login" | "enroll" | "step-up" | "add-passkey"; ownerId: string | null; session?: string; expires: number };

export type Refused = { refused: string; retryAfterMs?: number };
export type RelyingParty = { origin: string; rpID: string; rpName: string };

export class OwnerAuth {
  private sessions = new Map<string, OwnerSession>();
  private flows = new Map<string, Flow>();
  private proofs = new Map<string, { session: string; expires: number }>();
  private surge = { start: 0, count: 0, alertedAt: -Infinity };
  private readonly decoyKey = randomBytes(32);

  constructor(
    private readonly store: OwnerStore,
    readonly rp: RelyingParty,
    private readonly notifier: Notifier = NO_ALERTS,
    private readonly clock: () => number = Date.now,
    private readonly guard: FailureGuard = new FailureGuard(new MemoryFailureStore(), SIGN_IN_RULES, clock),
  ) {}

  /* ----- rate limits ----- */

  /** Refuses only this source (and, for steps with a 6-digit code, this account) while its delay runs. */
  private async gate(ip: string, account?: string): Promise<Refused | null> {
    const wait = await this.guard.wait(ip, account);
    return wait > 0 ? { refused: `Too many tries from here. Try again in ${waitWords(wait)}.`, retryAfterMs: wait } : null;
  }
  private async failed(ip: string, account?: string): Promise<void> {
    await this.guard.failed(ip, account);
    const now = this.clock();
    if (now - this.surge.start >= SURGE_WINDOW_MS) this.surge = { ...this.surge, start: now, count: 0 };
    this.surge.count++;
    if (this.surge.count >= SURGE_FAILURES && now - this.surge.alertedAt >= SURGE_ALERT_EVERY_MS) {
      this.surge.alertedAt = now;
      void this.alertAll(
        "Many failed sign-ins on your Recievr dashboard",
        `There were ${this.surge.count} failed sign-in attempts in the last 15 minutes. Nothing is locked: you can still sign in with your passkey, and each address trying is slowed down. If this continues, tighten the firewall in front of the dashboard.`,
      );
    }
  }
  private async alertAll(subject: string, text: string): Promise<void> {
    try {
      const owners = await this.store.list();
      const to = [...new Set(owners.flatMap((o) => [o.email, ...(o.recoveryEmail ? [o.recoveryEmail] : [])]))];
      if (to.length) await this.notifier.send(to, subject, text);
    } catch {
      /* alerts never block sign-in */
    }
  }

  private newFlow(f: Omit<Flow, "expires">): string {
    const now = this.clock();
    for (const [k, v] of this.flows) if (v.expires < now) this.flows.delete(k);
    while (this.flows.size >= MAX_FLOWS) this.flows.delete(this.flows.keys().next().value as string);
    const id = randomUUID();
    this.flows.set(id, { ...f, expires: now + FLOW_MS });
    return id;
  }
  private takeFlow(id: unknown, purpose: Flow["purpose"]): Flow | null {
    if (typeof id !== "string") return null;
    const f = this.flows.get(id);
    this.flows.delete(id);
    return f && f.purpose === purpose && f.expires >= this.clock() ? f : null;
  }

  private alert(o: OwnerRecord, subject: string, text: string, extra: string[] = []) {
    const to = [...new Set([o.email, ...(o.recoveryEmail ? [o.recoveryEmail] : []), ...extra])];
    void this.notifier.send(to, subject, `${text}\n\nIf this wasn't you, sign in and remove any passkey you don't recognise, then run "recievr owner reset-backup" on the server.`).catch(() => {});
  }

  private startSession(o: OwnerRecord, kind: SessionKind): string {
    const now = this.clock();
    const token = randomBytes(32).toString("base64url");
    this.sessions.set(sha(token), { ownerId: o.id, email: o.email, kind, created: now, seen: now });
    return token;
  }

  /* ----- sign-in with a passkey ----- */

  /**
   * Options for the browser. For an email that isn't an owner the answer looks
   * the same (a stable made-up passkey id shaped like a phone's), so the form
   * can't be used to find owners.
   */
  async loginOptions(ip: string, emailIn: string): Promise<{ flow: string; options: PublicKeyCredentialRequestOptionsJSON } | Refused> {
    const g = await this.gate(ip);
    if (g) return g;
    const email = normalizeEmail(String(emailIn));
    const o = validEmail(email) ? await this.store.byEmail(email) : null;
    const allow = o?.passkeys.length ? o.passkeys.map((p) => ({ id: p.id, ...(p.transports ? { transports: p.transports } : {}) })) : [{ id: createHmac("sha256", this.decoyKey).update(email).digest().subarray(0, 20).toString("base64url"), transports: ["internal", "hybrid"] }];
    const options = await generateAuthenticationOptions({ rpID: this.rp.rpID, allowCredentials: allow, userVerification: "required", timeout: 120_000 });
    return { flow: this.newFlow({ challenge: options.challenge, purpose: "login", ownerId: o?.id ?? null }), options };
  }

  async loginFinish(ip: string, flowId: unknown, response: AuthenticationResponseJSON): Promise<{ token: string; owner: OwnerRecord } | Refused> {
    const g = await this.gate(ip);
    if (g) return g;
    const f = this.takeFlow(flowId, "login");
    const o = f?.ownerId ? await this.store.byId(f.ownerId) : null;
    const ok = o && f ? await this.verifyAssertion(o, f.challenge, response) : false;
    if (!o || !ok) {
      await this.failed(ip);
      return { refused: "That passkey wasn't accepted. Try again." };
    }
    await this.guard.succeeded(ip);
    this.alert(o, "New sign-in to your Recievr dashboard", `Someone signed in to the Recievr owner dashboard as ${o.email} with a passkey, from ${ip}, at ${new Date(this.clock()).toUTCString()}.`);
    return { token: this.startSession(o, "full"), owner: o };
  }

  /** Verifies a passkey touch against this owner's passkeys and records its use. */
  private async verifyAssertion(o: OwnerRecord, challenge: string, response: AuthenticationResponseJSON): Promise<boolean> {
    const pk = typeof response?.id === "string" ? o.passkeys.find((p) => p.id === response.id) : undefined;
    if (!pk) return false;
    try {
      const v = await verifyAuthenticationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: this.rp.origin,
        expectedRPID: this.rp.rpID,
        requireUserVerification: true,
        credential: { id: pk.id, publicKey: Buffer.from(pk.publicKey, "base64url"), counter: pk.counter, ...(pk.transports ? { transports: pk.transports } : {}) },
      });
      if (!v.verified || !v.authenticationInfo.userVerified) return false;
      // A counter that goes backwards means a copied authenticator.
      const n = v.authenticationInfo.newCounter;
      if ((n > 0 || pk.counter > 0) && n <= pk.counter) return false;
      const fresh = (await this.store.byId(o.id)) ?? o;
      await this.store.put({ ...fresh, passkeys: fresh.passkeys.map((p) => (p.id === pk.id ? { ...p, counter: n, lastUsedAt: new Date(this.clock()).toISOString() } : p)) });
      return true;
    } catch {
      return false;
    }
  }

  /* ----- registering passkeys ----- */

  private async registrationOptions(o: OwnerRecord) {
    return generateRegistrationOptions({
      rpName: this.rp.rpName,
      rpID: this.rp.rpID,
      userName: o.email,
      userDisplayName: o.email,
      userID: Buffer.from(o.userHandle, "base64url"),
      attestationType: "none",
      excludeCredentials: o.passkeys.map((p) => ({ id: p.id, ...(p.transports ? { transports: p.transports } : {}) })),
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
      timeout: 180_000,
    });
  }

  private async saveRegistration(o: OwnerRecord, challenge: string, response: RegistrationResponseJSON, name: string): Promise<Passkey | null> {
    try {
      const v = await verifyRegistrationResponse({ response, expectedChallenge: challenge, expectedOrigin: this.rp.origin, expectedRPID: this.rp.rpID, requireUserVerification: true });
      if (!v.verified || !v.registrationInfo.userVerified) return null;
      const c = v.registrationInfo.credential;
      const fresh = (await this.store.byId(o.id)) ?? o;
      if (fresh.passkeys.some((p) => p.id === c.id) || fresh.passkeys.length >= 10) return null;
      const pk: Passkey = {
        id: c.id,
        publicKey: Buffer.from(c.publicKey).toString("base64url"),
        counter: c.counter,
        ...(c.transports?.length ? { transports: c.transports as string[] } : {}),
        name: String(name ?? "").trim().slice(0, 40) || "Passkey",
        createdAt: new Date(this.clock()).toISOString(),
        lastUsedAt: null,
        backedUp: v.registrationInfo.credentialBackedUp,
      };
      await this.store.put({ ...fresh, passkeys: [...fresh.passkeys, pk], enroll: null });
      return pk;
    } catch {
      return null;
    }
  }

  private async ownerByEnrollToken(token: unknown): Promise<OwnerRecord | null> {
    if (typeof token !== "string" || token.length > 64) return null;
    const want = Buffer.from(sha(token));
    const o = (await this.store.list()).find((x) => x.enroll && timingSafeEqual(Buffer.from(x.enroll.tokenHash), want));
    return o && o.enroll && Date.parse(o.enroll.expiresAt) >= this.clock() ? o : null;
  }

  /** First passkey, from the one-time link the server printed. */
  async enrollOptions(ip: string, token: unknown): Promise<{ flow: string; email: string; options: PublicKeyCredentialCreationOptionsJSON } | Refused> {
    const g = await this.gate(ip);
    if (g) return g;
    const o = await this.ownerByEnrollToken(token);
    if (!o) {
      await this.failed(ip);
      return { refused: "This setup link has expired or was already used. Ask for a new one on the server." };
    }
    const options = await this.registrationOptions(o);
    return { flow: this.newFlow({ challenge: options.challenge, purpose: "enroll", ownerId: o.id, session: sha(String(token)) }), email: o.email, options };
  }

  async enrollFinish(ip: string, flowId: unknown, response: RegistrationResponseJSON, name: string): Promise<{ token: string; owner: OwnerRecord } | Refused> {
    const f = this.takeFlow(flowId, "enroll");
    const o = f?.ownerId ? await this.store.byId(f.ownerId) : null;
    // The link must still be the live one: a newer link or a used one ends this flow.
    if (!f || !o || !o.enroll || o.enroll.tokenHash !== f.session || Date.parse(o.enroll.expiresAt) < this.clock()) return { refused: "This setup link has expired or was already used. Ask for a new one on the server." };
    const pk = await this.saveRegistration(o, f.challenge, response, name);
    if (!pk) {
      await this.failed(ip);
      return { refused: "That passkey couldn't be saved. Try again." };
    }
    this.alert(o, "A passkey was added to your Recievr dashboard", `A passkey named "${pk.name}" was registered for ${o.email} from ${ip}.`);
    return { token: this.startSession(o, "full"), owner: o };
  }

  /** Another passkey, from inside a session. A full session needs a passkey proof; a recovery session doesn't (that's what it's for). */
  async addPasskeyOptions(token: string | undefined, proof: unknown): Promise<{ flow: string; options: PublicKeyCredentialCreationOptionsJSON } | Refused> {
    const s = this.session(token);
    if (!s) return { refused: "Sign in again." };
    if (s.kind === "full" && !this.useProof(token, proof)) return { refused: "Confirm with your passkey first." };
    const o = await this.store.byId(s.ownerId);
    if (!o) return { refused: "Sign in again." };
    const options = await this.registrationOptions(o);
    return { flow: this.newFlow({ challenge: options.challenge, purpose: "add-passkey", ownerId: o.id, session: sha(token as string) }), options };
  }

  async addPasskeyFinish(ip: string, token: string | undefined, flowId: unknown, response: RegistrationResponseJSON, name: string): Promise<{ passkey: Passkey; endedRecovery: boolean } | Refused> {
    const s = this.session(token);
    const f = this.takeFlow(flowId, "add-passkey");
    if (!s || !f || f.session !== sha(token as string) || f.ownerId !== s.ownerId) return { refused: "Start again." };
    const o = await this.store.byId(s.ownerId);
    if (!o) return { refused: "Sign in again." };
    const pk = await this.saveRegistration(o, f.challenge, response, name);
    if (!pk) return { refused: "That passkey couldn't be saved. Try again." };
    this.alert(o, "A passkey was added to your Recievr dashboard", `A passkey named "${pk.name}" was registered for ${o.email} from ${ip}${s.kind === "recovery" ? " using recovery" : ""}.`);
    // After recovery, sign in properly with the new passkey.
    if (s.kind === "recovery") this.signOut(token);
    return { passkey: pk, endedRecovery: s.kind === "recovery" };
  }

  async removePasskey(token: string | undefined, proof: unknown, id: string): Promise<{ ok: true } | Refused> {
    const s = this.session(token);
    if (!s || s.kind !== "full") return { refused: "Sign in again." };
    if (!this.useProof(token, proof)) return { refused: "Confirm with your passkey first." };
    const o = await this.store.byId(s.ownerId);
    if (!o || !o.passkeys.some((p) => p.id === id)) return { refused: "That passkey isn't on this account." };
    if (o.passkeys.length <= 1) return { refused: "Add another passkey before removing your last one." };
    await this.store.put({ ...o, passkeys: o.passkeys.filter((p) => p.id !== id) });
    this.signOutOwner(o.id, token); // whoever used that passkey is out
    this.alert(o, "A passkey was removed from your Recievr dashboard", `A passkey was removed from ${o.email}. Other sessions were signed out.`);
    return { ok: true };
  }

  /* ----- recovery ----- */

  /** Lost every passkey: the authenticator code AND a recovery code open a session that can only add a passkey. */
  async recover(ip: string, emailIn: string, code: string, recoveryCode: string): Promise<{ token: string; owner: OwnerRecord } | Refused> {
    const email = normalizeEmail(String(emailIn));
    const account = sha(`recover:${email}`);
    const g = await this.gate(ip, account);
    if (g) return g;
    const o = validEmail(email) ? await this.store.byEmail(email) : null;
    const step = o ? matchTotp(unbase32(o.totp), String(code), this.clock()) : null;
    const rc = sha(cleanRecoveryCode(String(recoveryCode)));
    const rcOk = !!o && o.recoveryCodes.some((h) => timingSafeEqual(Buffer.from(h), Buffer.from(rc)));
    if (!o || step === null || step <= o.totpLastStep || !rcOk) {
      await this.failed(ip, account);
      return { refused: "Those codes don't match." };
    }
    await this.store.put({ ...o, totpLastStep: step, recoveryCodes: o.recoveryCodes.filter((h) => h !== rc) });
    await this.guard.succeeded(ip, account);
    this.alert(o, "Recovery was used on your Recievr dashboard", `Someone used a recovery code for ${o.email} from ${ip}. They can add a passkey in the next 15 minutes. ${o.recoveryCodes.length - 1} recovery codes are left.`);
    return { token: this.startSession(o, "recovery"), owner: o };
  }

  /* ----- sessions ----- */

  /** `there` false: an open page asked by itself, which doesn't keep a sign-in alive. */
  session(token: string | undefined, there = true): OwnerSession | null {
    if (!token || token.length > 100) return null;
    const k = sha(token);
    const s = this.sessions.get(k);
    const now = this.clock();
    if (!s || now - s.seen > IDLE_MS || now - s.created > (s.kind === "recovery" ? RECOVERY_MS : MAX_MS)) {
      this.sessions.delete(k);
      return null;
    }
    if (there) s.seen = now;
    return s;
  }

  signOut(token: string | undefined) {
    if (!token) return;
    const k = sha(token);
    this.sessions.delete(k);
    for (const [p, v] of this.proofs) if (v.session === k) this.proofs.delete(p);
  }

  /** Signs out every session of an owner, except optionally the current one. */
  signOutOwner(ownerId: string, except?: string) {
    const keep = except ? sha(except) : null;
    for (const [k, s] of this.sessions) if (s.ownerId === ownerId && k !== keep) this.sessions.delete(k);
  }

  /* ----- step-up: a fresh passkey touch for one sensitive change ----- */

  async stepUpOptions(token: string | undefined): Promise<{ flow: string; options: PublicKeyCredentialRequestOptionsJSON } | Refused> {
    const s = this.session(token);
    if (!s || s.kind !== "full") return { refused: "Sign in again." };
    const o = await this.store.byId(s.ownerId);
    if (!o) return { refused: "Sign in again." };
    const options = await generateAuthenticationOptions({ rpID: this.rp.rpID, allowCredentials: o.passkeys.map((p) => ({ id: p.id, ...(p.transports ? { transports: p.transports } : {}) })), userVerification: "required", timeout: 120_000 });
    return { flow: this.newFlow({ challenge: options.challenge, purpose: "step-up", ownerId: o.id, session: sha(token as string) }), options };
  }

  async stepUpFinish(token: string | undefined, flowId: unknown, response: AuthenticationResponseJSON): Promise<{ proof: string } | Refused> {
    const s = this.session(token);
    const f = this.takeFlow(flowId, "step-up");
    if (!s || !f || f.session !== sha(token as string)) return { refused: "Start again." };
    const o = await this.store.byId(s.ownerId);
    if (!o || !(await this.verifyAssertion(o, f.challenge, response))) return { refused: "That passkey wasn't accepted." };
    const proof = randomBytes(24).toString("base64url");
    this.proofs.set(sha(proof), { session: sha(token as string), expires: this.clock() + PROOF_MS });
    return { proof };
  }

  /** True once per proof, only for the session that earned it, within two minutes. */
  useProof(token: string | undefined, proof: unknown): boolean {
    if (!token || typeof proof !== "string" || proof.length > 64) return false;
    const k = sha(proof);
    const p = this.proofs.get(k);
    this.proofs.delete(k);
    return !!p && p.session === sha(token) && p.expires >= this.clock();
  }

  /** A fresh authenticator code for this owner (never reused). */
  async useCode(ownerId: string, code: unknown): Promise<boolean> {
    const o = await this.store.byId(ownerId);
    if (!o || typeof code !== "string") return false;
    const step = matchTotp(unbase32(o.totp), code, this.clock());
    if (step === null || step <= o.totpLastStep) return false;
    await this.store.put({ ...o, totpLastStep: step });
    return true;
  }

  /* ----- account settings ----- */

  async setRecoveryEmail(token: string | undefined, by: { proof?: unknown; code?: unknown }, emailIn: string | null): Promise<{ ok: true } | Refused> {
    const s = this.session(token);
    if (!s || s.kind !== "full") return { refused: "Sign in again." };
    const next = emailIn === null || emailIn.trim() === "" ? null : normalizeEmail(emailIn);
    if (next !== null && !validEmail(next)) return { refused: "That isn't an email address." };
    const confirmed = by.proof !== undefined ? this.useProof(token, by.proof) : await this.useCode(s.ownerId, by.code);
    if (!confirmed) return { refused: by.proof !== undefined ? "Confirm with your passkey first." : "That code isn't right. Use the current code from your authenticator app." };
    const o = await this.store.byId(s.ownerId);
    if (!o) return { refused: "Sign in again." };
    const before = o.recoveryEmail;
    await this.store.put({ ...o, recoveryEmail: next });
    // Tell the old address too, so a quiet swap can't go unnoticed.
    this.alert({ ...o, recoveryEmail: next }, "Your Recievr recovery address changed", `The recovery address for ${o.email} changed from ${before ?? "none"} to ${next ?? "none"}.`, before ? [before] : []);
    return { ok: true };
  }

  async newRecoveryCodes(token: string | undefined, proof: unknown): Promise<{ codes: string[] } | Refused> {
    const s = this.session(token);
    if (!s || s.kind !== "full") return { refused: "Sign in again." };
    if (!this.useProof(token, proof)) return { refused: "Confirm with your passkey first." };
    const o = await this.store.byId(s.ownerId);
    if (!o) return { refused: "Sign in again." };
    const c = recoveryCodes();
    await this.store.put({ ...o, recoveryCodes: c.stored });
    this.alert(o, "New Recievr recovery codes", `New recovery codes were made for ${o.email}. The old ones no longer work.`);
    return { codes: c.shown };
  }
}
