/**
 * Merchant accounts: the people who sign in to the merchant dashboard, the
 * organisations they belong to, and what each of them may do.
 *
 *  - Sign-up is an email address and a 6-digit code (kept as a keyed hash,
 *    good for 10 minutes and 5 tries), then a passkey. Nothing is created
 *    until the code checks out, and the reply to "send me a code" is the same
 *    whether or not the address has an account.
 *  - An email code can only open a brand-new account. It never adds a passkey
 *    to an account that exists, so a hacked inbox alone gets nobody in.
 *  - Sign-in is a passkey with user verification. No password, no email link.
 *  - Sessions are stored as keyed hashes in the database every server shares,
 *    end after 30 idle minutes or 12 hours, and can all be ended at once.
 *    A sign-in from a network the account hasn't used before is emailed.
 *  - Changes to keys, money or where money goes need a fresh passkey touch,
 *    the right role, and no recovery in progress on the account.
 *  - Recovery: a recovery code AND an email code start a 72-hour wait. The
 *    account's address and its recovery contact are told at once and can
 *    cancel. After the wait the person may add a passkey and nothing else.
 *  - Five roles. A large payout needs a second person to approve it.
 *  - New accounts open in test mode only.
 */
import { createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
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
import { FailureGuard, MemoryFailureStore, SIGN_IN_RULES } from "@recieve/core";
import type { Sealer, SqlClient } from "@recieve/engine";
import { cleanRecoveryCode, normalizeEmail, recoveryCodes, sha, validEmail, waitWords, type Notifier, type Passkey, type RelyingParty } from "./owner.js";

/* ---------- roles ---------- */

export const ROLES = ["owner", "admin", "developer", "finance", "viewer"] as const;
export type Role = (typeof ROLES)[number];

export type Action = "view" | "projects.create" | "keys.manage" | "addresses.manage" | "payouts.create" | "payouts.approve" | "members.manage";

const CAN: Record<Action, readonly Role[]> = {
  view: ROLES,
  "projects.create": ["owner", "admin", "developer"],
  "keys.manage": ["owner", "admin", "developer"],
  "addresses.manage": ["owner", "admin"],
  "payouts.create": ["owner", "admin", "finance"],
  "payouts.approve": ["owner", "admin", "finance"],
  "members.manage": ["owner", "admin"],
};

/** Actions that touch keys, money, where money goes, or who has access: a fresh passkey touch, and never during a recovery. */
const SENSITIVE = new Set<Action>(["projects.create", "keys.manage", "addresses.manage", "payouts.create", "payouts.approve", "members.manage"]);

export const can = (role: Role, action: Action) => CAN[action].includes(role);

/* ---------- records ---------- */

export type PendingRecovery = { startedAt: string; readyAt: string; tokenHash: string; cancelHash: string; ip: string };
export type Account = {
  id: string;
  email: string;
  /** WebAuthn user handle: random, never the email. */
  userHandle: string;
  passkeys: Passkey[];
  /** Keyed hash of each unused recovery code. */
  recoveryCodes: string[];
  /** Optional second address: told about every recovery and able to cancel it. */
  recoveryContact: string | null;
  recovery: PendingRecovery | null;
  /** Keyed hashes of networks this account has signed in from (most recent last). */
  networks: string[];
  createdAt: string;
};
export type Org = {
  id: string;
  name: string;
  mode: "test";
  projects: string[];
  /** The referral code the person arrived with, kept for when the business goes live (test projects earn nobody anything). */
  referral?: string;
  createdAt: string;
};
export type Member = { orgId: string; accountId: string; role: Role; addedAt: string; addedBy: string | null };
export type Invite = { id: string; orgId: string; email: string; role: Role; tokenHash: string; expiresAt: string; by: string };
export type AccountAudit = { at: string; action: string; by?: string; org?: string; detail?: string; ip: string };

export type AppSession = { accountId: string; kind: "full" | "recovery"; created: number; seen: number };
/** A refusal, with the HTTP status and code the server answers with. */
export type No = { refused: string; status: number; code: string; retryAfterMs?: number };

const no = (refused: string, status = 400, code = "INVALID_REQUEST", retryAfterMs?: number): No => ({ refused, status, code, ...(retryAfterMs ? { retryAfterMs } : {}) });
export const isNo = (x: unknown): x is No => typeof x === "object" && x !== null && "refused" in x;

/* ---------- storage: every server shares it ---------- */

export class AccountStore {
  constructor(
    private readonly db: SqlClient,
    private readonly sealer: Sealer,
    private readonly pepper: string,
  ) {}

  async migrate() {
    await this.db.query(`create table if not exists recieve_accounts (id text primary key, email_tag text not null unique, sealed text not null)`);
    await this.db.query(`create table if not exists recieve_orgs (id text primary key, sealed text not null)`);
    await this.db.query(`create table if not exists recieve_members (org_id text not null, account_id text not null, sealed text not null, primary key (org_id, account_id))`);
    await this.db.query(`create table if not exists recieve_invites (id text primary key, org_id text not null, token_tag text not null unique, sealed text not null)`);
    await this.db.query(`create table if not exists recieve_app_sessions (tag text primary key, account_id text not null, sealed text not null)`);
    // Short-lived things: sign-up codes, passkey challenges, passkey proofs, counters.
    await this.db.query(`create table if not exists recieve_app_kv (k text primary key, v text not null, expires bigint not null)`);
    await this.db.query(`create table if not exists recieve_account_audit (n bigserial primary key, org_id text, sealed text not null)`);
  }

  /** Keyed hash for lookup columns: found by exact value, never readable, useless without the server's secret. */
  tag(v: string) {
    return createHmac("sha256", this.pepper).update(v).digest("base64url");
  }
  private open<T>(s: string): T {
    return JSON.parse(this.sealer.open(s)) as T;
  }
  private seal(v: unknown) {
    return this.sealer.seal(JSON.stringify(v));
  }

  /* accounts */
  async byEmail(email: string): Promise<Account | null> {
    const r = await this.db.query<{ sealed: string }>(`select sealed from recieve_accounts where email_tag = $1`, [this.tag(`email:${normalizeEmail(email)}`)]);
    return r.rows[0] ? this.open<Account>(r.rows[0].sealed) : null;
  }
  async byId(id: string): Promise<Account | null> {
    const r = await this.db.query<{ sealed: string }>(`select sealed from recieve_accounts where id = $1`, [id]);
    return r.rows[0] ? this.open<Account>(r.rows[0].sealed) : null;
  }
  /** Fails if another account already has the address. */
  async insert(a: Account) {
    await this.db.query(`insert into recieve_accounts (id, email_tag, sealed) values ($1, $2, $3)`, [a.id, this.tag(`email:${a.email}`), this.seal(a)]);
  }
  async put(a: Account) {
    await this.db.query(`update recieve_accounts set sealed = $2 where id = $1`, [a.id, this.seal(a)]);
  }

  /* organisations and members */
  async org(id: string): Promise<Org | null> {
    const r = await this.db.query<{ sealed: string }>(`select sealed from recieve_orgs where id = $1`, [id]);
    return r.rows[0] ? this.open<Org>(r.rows[0].sealed) : null;
  }
  async putOrg(o: Org) {
    await this.db.query(`insert into recieve_orgs (id, sealed) values ($1, $2) on conflict (id) do update set sealed = excluded.sealed`, [o.id, this.seal(o)]);
  }
  async member(orgId: string, accountId: string): Promise<Member | null> {
    const r = await this.db.query<{ sealed: string }>(`select sealed from recieve_members where org_id = $1 and account_id = $2`, [orgId, accountId]);
    return r.rows[0] ? this.open<Member>(r.rows[0].sealed) : null;
  }
  async members(orgId: string): Promise<Member[]> {
    const r = await this.db.query<{ sealed: string }>(`select sealed from recieve_members where org_id = $1`, [orgId]);
    return r.rows.map((x) => this.open<Member>(x.sealed));
  }
  async membershipsOf(accountId: string): Promise<Member[]> {
    const r = await this.db.query<{ sealed: string }>(`select sealed from recieve_members where account_id = $1`, [accountId]);
    return r.rows.map((x) => this.open<Member>(x.sealed));
  }
  async putMember(m: Member) {
    await this.db.query(`insert into recieve_members (org_id, account_id, sealed) values ($1, $2, $3) on conflict (org_id, account_id) do update set sealed = excluded.sealed`, [m.orgId, m.accountId, this.seal(m)]);
  }
  async removeMember(orgId: string, accountId: string) {
    await this.db.query(`delete from recieve_members where org_id = $1 and account_id = $2`, [orgId, accountId]);
  }

  /* invitations */
  async putInvite(i: Invite) {
    await this.db.query(`insert into recieve_invites (id, org_id, token_tag, sealed) values ($1, $2, $3, $4)`, [i.id, i.orgId, i.tokenHash, this.seal(i)]);
  }
  async takeInvite(tokenHash: string): Promise<Invite | null> {
    const r = await this.db.query<{ sealed: string }>(`delete from recieve_invites where token_tag = $1 returning sealed`, [tokenHash]);
    return r.rows[0] ? this.open<Invite>(r.rows[0].sealed) : null;
  }
  async invites(orgId: string): Promise<Invite[]> {
    const r = await this.db.query<{ sealed: string }>(`select sealed from recieve_invites where org_id = $1`, [orgId]);
    return r.rows.map((x) => this.open<Invite>(x.sealed));
  }

  /* sessions */
  async session(tag: string): Promise<AppSession | null> {
    const r = await this.db.query<{ sealed: string }>(`select sealed from recieve_app_sessions where tag = $1`, [tag]);
    return r.rows[0] ? this.open<AppSession>(r.rows[0].sealed) : null;
  }
  async putSession(tag: string, s: AppSession) {
    await this.db.query(`insert into recieve_app_sessions (tag, account_id, sealed) values ($1, $2, $3) on conflict (tag) do update set sealed = excluded.sealed`, [tag, s.accountId, this.seal(s)]);
  }
  async dropSession(tag: string) {
    await this.db.query(`delete from recieve_app_sessions where tag = $1`, [tag]);
  }
  async dropSessionsOf(accountId: string, keep?: string) {
    await this.db.query(`delete from recieve_app_sessions where account_id = $1 and tag <> $2`, [accountId, keep ?? ""]);
  }

  /* short-lived values */
  async kvPut(k: string, v: unknown, expires: number) {
    await this.db.query(`insert into recieve_app_kv (k, v, expires) values ($1, $2, $3) on conflict (k) do update set v = excluded.v, expires = excluded.expires`, [k, this.seal(v), expires]);
  }
  async kvGet<T>(k: string, now: number): Promise<T | null> {
    const r = await this.db.query<{ v: string; expires: string | number }>(`select v, expires from recieve_app_kv where k = $1`, [k]);
    const row = r.rows[0];
    return row && Number(row.expires) >= now ? this.open<T>(row.v) : null;
  }
  /** Read and delete in one step, so a value can be used once even with many servers. */
  async kvTake<T>(k: string, now: number): Promise<T | null> {
    const r = await this.db.query<{ v: string; expires: string | number }>(`delete from recieve_app_kv where k = $1 returning v, expires`, [k]);
    const row = r.rows[0];
    return row && Number(row.expires) >= now ? this.open<T>(row.v) : null;
  }
  async kvDel(k: string) {
    await this.db.query(`delete from recieve_app_kv where k = $1`, [k]);
  }
  /** Adds one to a counter that starts over each window; returns the new count. */
  async count(k: string, windowMs: number, now: number): Promise<number> {
    const r = await this.db.query<{ v: string }>(
      `insert into recieve_app_kv (k, v, expires) values ($1, '1', $2)
       on conflict (k) do update set
         v = case when recieve_app_kv.expires < $3 then '1' else (recieve_app_kv.v::int + 1)::text end,
         expires = case when recieve_app_kv.expires < $3 then $2 else recieve_app_kv.expires end
       returning v`,
      [k, now + windowMs, now],
    );
    return Number(r.rows[0]?.v ?? 1);
  }
  async sweep(now: number) {
    await this.db.query(`delete from recieve_app_kv where expires < $1`, [now]);
  }

  /* activity */
  async audit(e: AccountAudit) {
    await this.db.query(`insert into recieve_account_audit (org_id, sealed) values ($1, $2)`, [e.org ? this.tag(`org:${e.org}`) : null, this.seal(e)]);
  }
  async activity(orgId: string, limit = 100): Promise<AccountAudit[]> {
    const r = await this.db.query<{ sealed: string }>(`select sealed from recieve_account_audit where org_id = $1 order by n desc limit $2`, [this.tag(`org:${orgId}`), limit]);
    return r.rows.map((x) => this.open<AccountAudit>(x.sealed));
  }
}

/* ---------- rules ---------- */

const MIN = 60_000;
const HOUR = 60 * MIN;
export const LIMITS = Object.freeze({
  codeMs: 10 * MIN,
  codeTries: 5,
  codesPerEmailPerHour: 3,
  codesPerNetworkPerHour: 20,
  ticketMs: 15 * MIN,
  idleMs: 30 * MIN,
  maxMs: 12 * HOUR,
  recoverySessionMs: 15 * MIN,
  recoveryWaitMs: 72 * HOUR,
  flowMs: 3 * MIN,
  proofMs: 2 * MIN,
  inviteMs: 7 * 24 * HOUR,
  maxPasskeys: 10,
  maxProjectsPerOrg: 20,
});

/**
 * Addresses from throwaway inbox services. Sign-up refuses them; the abuse
 * layer (build plan M4) replaces this short list with a maintained one.
 */
const DISPOSABLE = new Set([
  "mailinator.com", "guerrillamail.com", "guerrillamail.net", "sharklasers.com", "10minutemail.com", "temp-mail.org", "tempmail.com", "throwawaymail.com",
  "yopmail.com", "trashmail.com", "getnada.com", "dispostable.com", "maildrop.cc", "fakeinbox.com", "mintemail.com", "mohmal.com", "emailondeck.com", "tempail.com",
  "spamgourmet.com", "mailnesia.com", "burnermail.io", "tempr.email", "moakt.com", "mailpoof.com", "inboxkitten.com", "1secmail.com",
]);
export const disposable = (email: string) => {
  const d = email.split("@")[1] ?? "";
  return [...DISPOSABLE].some((x) => d === x || d.endsWith(`.${x}`));
};

/** The network an address belongs to for counting: the address itself for IPv4, the /56 for IPv6. */
export function networkOf(ip: string): string {
  const v4 = ip.replace(/^::ffff:/i, "");
  if (/^\d+\.\d+\.\d+\.\d+$/.test(v4)) return v4;
  const [head = "", tail = ""] = ip.toLowerCase().split("::");
  const a = head ? head.split(":") : [];
  const b = tail ? tail.split(":") : [];
  const full = [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill("0"), ...b].map((x) => x.padStart(4, "0"));
  return `${full.slice(0, 3).join(":")}:${(full[3] ?? "0000").slice(0, 2)}::/56`;
}

const sixDigits = () => String(randomInt(0, 1_000_000)).padStart(6, "0");
const token = () => randomBytes(32).toString("base64url");
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

type Code = { hash: string; tries: number; expires: number };
type Ticket = { email: string; userHandle: string };
type Flow = { challenge: string; purpose: "signup" | "login" | "step-up" | "add-passkey"; accountId: string | null; session?: string; ticket?: string; orgName?: string };

const SENT = "If that address can sign up, a code is on its way. It works for 10 minutes.";

/* ---------- the service ---------- */

export class Accounts {
  private readonly decoyKey = randomBytes(32);

  constructor(
    readonly store: AccountStore,
    readonly rp: RelyingParty,
    private readonly mail: Notifier,
    private readonly clock: () => number = Date.now,
    private readonly guard: FailureGuard = new FailureGuard(new MemoryFailureStore(), SIGN_IN_RULES, clock),
  ) {}

  private now() {
    return this.clock();
  }
  private iso() {
    return new Date(this.clock()).toISOString();
  }

  private async gate(ip: string, account?: string): Promise<No | null> {
    const wait = await this.guard.wait(ip, account);
    return wait > 0 ? no(`Too many tries from here. Try again in ${waitWords(wait)}.`, 429, "RATE_LIMITED", wait) : null;
  }

  private send(to: (string | null)[], subject: string, text: string) {
    const list = [...new Set(to.filter((x): x is string => !!x))];
    if (list.length) void this.mail.send(list, subject, text).catch(() => {});
  }
  private tell(a: Account, subject: string, text: string, extra: (string | null)[] = []) {
    this.send([a.email, a.recoveryContact, ...extra], subject, `${text}\n\nIf this wasn't you, sign in with your passkey, remove anything you don't recognise and sign out everywhere.`);
  }

  /* ----- email codes ----- */

  /**
   * Sends a code if the limits allow: 3 an hour per address, 20 an hour per
   * network. Over a limit, nothing is sent and the reply doesn't change.
   */
  private async sendCode(ip: string, email: string, purpose: "signup" | "recover"): Promise<void> {
    const now = this.now();
    const perEmail = await this.store.count(`n:email:${this.store.tag(email)}`, HOUR, now);
    const perNet = await this.store.count(`n:net:${this.store.tag(networkOf(ip))}`, HOUR, now);
    if (perEmail > LIMITS.codesPerEmailPerHour || perNet > LIMITS.codesPerNetworkPerHour) return;
    const code = sixDigits();
    await this.store.kvPut(`code:${purpose}:${this.store.tag(email)}`, { hash: this.store.tag(`code:${purpose}:${email}:${code}`), tries: 0, expires: now + LIMITS.codeMs } satisfies Code, now + LIMITS.codeMs);
    const what = purpose === "signup" ? "Your Recieve sign-up code" : "Your Recieve recovery code";
    this.send([email], `${what} is ${code}`, `${what} is ${code}. It works for 10 minutes. Nobody from Recieve will ever ask you for it.`);
  }

  /** True once for the right code; a wrong one uses up a try, and the fifth wrong one ends the code. */
  private async checkCode(email: string, purpose: "signup" | "recover", code: string): Promise<boolean> {
    const k = `code:${purpose}:${this.store.tag(email)}`;
    const now = this.now();
    const c = await this.store.kvTake<Code>(k, now);
    if (!c) return false;
    const ok = /^\d{6}$/.test(code) && same(c.hash, this.store.tag(`code:${purpose}:${email}:${code}`));
    // A wrong try puts the code back with one try fewer and its original expiry; the fifth wrong try ends it.
    if (!ok && c.tries + 1 < LIMITS.codeTries) await this.store.kvPut(k, { ...c, tries: c.tries + 1 }, c.expires);
    return ok;
  }

  /* ----- sign-up ----- */

  /** Step 1. The same answer for every well-formed address, account or not. */
  async signupStart(ip: string, emailIn: unknown): Promise<{ sent: string } | No> {
    const email = normalizeEmail(String(emailIn ?? ""));
    if (!validEmail(email)) return no("That isn't an email address.");
    if (disposable(email)) return no("Use an address you'll keep. Throwaway inboxes can't hold an account.");
    const g = await this.gate(ip);
    if (g) return g;
    if (await this.store.byEmail(email)) {
      // No code: a code can't do anything for an account that exists. Say so to the owner of the inbox.
      const now = this.now();
      const n = await this.store.count(`n:email:${this.store.tag(email)}`, HOUR, now);
      if (n <= LIMITS.codesPerEmailPerHour) this.send([email], "Someone tried to sign up with your address", "Someone tried to start a new Recieve account with this address, which already has one. Nothing changed. To get in, sign in with your passkey.");
      return { sent: SENT };
    }
    await this.sendCode(ip, email, "signup");
    return { sent: SENT };
  }

  /** Step 2. A right code gives a short ticket to register the first passkey. Still nothing is stored but the ticket. */
  async signupVerify(ip: string, emailIn: unknown, code: unknown): Promise<{ ticket: string } | No> {
    const email = normalizeEmail(String(emailIn ?? ""));
    const account = `signup:${this.store.tag(email)}`;
    const g = await this.gate(ip, account);
    if (g) return g;
    if (!validEmail(email) || !(await this.checkCode(email, "signup", String(code ?? "")))) {
      await this.guard.failed(ip, account);
      return no("That code isn't right, or it has expired. Check the newest email, or ask for a new code.", 401, "UNAUTHORIZED");
    }
    await this.guard.succeeded(ip, account);
    const t = token();
    await this.store.kvPut(`ticket:${this.store.tag(t)}`, { email, userHandle: token() } satisfies Ticket, this.now() + LIMITS.ticketMs);
    return { ticket: t };
  }

  /** Step 3. Passkey options for the new account. Refused if the address already has an account. */
  async signupPasskeyOptions(ticketIn: unknown, orgName?: unknown): Promise<{ flow: string; options: PublicKeyCredentialCreationOptionsJSON } | No> {
    const t = typeof ticketIn === "string" && ticketIn.length <= 64 ? ticketIn : "";
    const ticket = t ? await this.store.kvGet<Ticket>(`ticket:${this.store.tag(t)}`, this.now()) : null;
    if (!ticket) return no("This sign-up has expired. Start again with your email.", 401, "UNAUTHORIZED");
    if (await this.store.byEmail(ticket.email)) return no("This address already has an account. Sign in with your passkey.", 409, "CONFLICT");
    const options = await generateRegistrationOptions({
      rpName: this.rp.rpName,
      rpID: this.rp.rpID,
      userName: ticket.email,
      userDisplayName: ticket.email,
      userID: Buffer.from(ticket.userHandle, "base64url"),
      attestationType: "none",
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
      timeout: 180_000,
    });
    const name = String(orgName ?? "").trim().slice(0, 80);
    return { flow: await this.newFlow({ challenge: options.challenge, purpose: "signup", accountId: null, ticket: this.store.tag(t), ...(name ? { orgName: name } : {}) }), options };
  }

  /** Step 4. The passkey checks out: now the account, its organisation (test mode) and its recovery codes are made. */
  async signupFinish(ip: string, ticketIn: unknown, flowId: unknown, response: RegistrationResponseJSON, name: unknown): Promise<{ token: string; account: Account; org: Org; recoveryCodes: string[] } | No> {
    const t = typeof ticketIn === "string" && ticketIn.length <= 64 ? ticketIn : "";
    const f = await this.takeFlow(flowId, "signup");
    if (!t || !f || f.ticket !== this.store.tag(t)) return no("Start again.", 401, "UNAUTHORIZED");
    const ticket = await this.store.kvTake<Ticket>(`ticket:${this.store.tag(t)}`, this.now());
    if (!ticket) return no("This sign-up has expired. Start again with your email.", 401, "UNAUTHORIZED");
    const pk = await this.verifyRegistration(f.challenge, response, name);
    if (!pk) {
      await this.guard.failed(ip);
      return no("That passkey couldn't be saved. Try again.", 400);
    }
    const codes = recoveryCodes();
    const account: Account = {
      id: `acct_${randomBytes(9).toString("hex")}`,
      email: ticket.email,
      userHandle: ticket.userHandle,
      passkeys: [pk],
      recoveryCodes: codes.stored.map((h) => this.store.tag(`rc:${h}`)),
      recoveryContact: null,
      recovery: null,
      networks: [this.store.tag(`net:${networkOf(ip)}`)],
      createdAt: this.iso(),
    };
    try {
      await this.store.insert(account);
    } catch {
      return no("This address already has an account. Sign in with your passkey.", 409, "CONFLICT");
    }
    const org: Org = { id: `org_${randomBytes(9).toString("hex")}`, name: f.orgName || ticket.email.split("@")[1] || "My business", mode: "test", projects: [], createdAt: this.iso() };
    await this.store.putOrg(org);
    await this.store.putMember({ orgId: org.id, accountId: account.id, role: "owner", addedAt: this.iso(), addedBy: null });
    await this.store.audit({ at: this.iso(), action: "account opened", by: account.id, org: org.id, ip });
    this.send([account.email], "Welcome to Recieve", "Your account is open in test mode. Add a second passkey on another device, and keep your recovery codes somewhere safe and offline.");
    return { token: await this.startSession(account, "full"), account, org, recoveryCodes: codes.shown };
  }

  /* ----- passkeys ----- */

  private async newFlow(f: Flow): Promise<string> {
    const id = randomUUID();
    await this.store.kvPut(`flow:${id}`, f, this.now() + LIMITS.flowMs);
    return id;
  }
  private async takeFlow(id: unknown, purpose: Flow["purpose"]): Promise<Flow | null> {
    if (typeof id !== "string" || id.length > 40) return null;
    const f = await this.store.kvTake<Flow>(`flow:${id}`, this.now());
    return f && f.purpose === purpose ? f : null;
  }

  private async verifyRegistration(challenge: string, response: RegistrationResponseJSON, name: unknown): Promise<Passkey | null> {
    try {
      const v = await verifyRegistrationResponse({ response, expectedChallenge: challenge, expectedOrigin: this.rp.origin, expectedRPID: this.rp.rpID, requireUserVerification: true });
      if (!v.verified || !v.registrationInfo.userVerified) return null;
      const c = v.registrationInfo.credential;
      return {
        id: c.id,
        publicKey: Buffer.from(c.publicKey).toString("base64url"),
        counter: c.counter,
        ...(c.transports?.length ? { transports: c.transports as string[] } : {}),
        name: String(name ?? "").trim().slice(0, 40) || "Passkey",
        createdAt: this.iso(),
        lastUsedAt: null,
        backedUp: v.registrationInfo.credentialBackedUp,
      };
    } catch {
      return null;
    }
  }

  private async verifyAssertion(a: Account, challenge: string, response: AuthenticationResponseJSON): Promise<boolean> {
    const pk = typeof response?.id === "string" ? a.passkeys.find((p) => p.id === response.id) : undefined;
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
      const n = v.authenticationInfo.newCounter;
      if ((n > 0 || pk.counter > 0) && n <= pk.counter) return false; // a copied authenticator
      const fresh = (await this.store.byId(a.id)) ?? a;
      await this.store.put({ ...fresh, passkeys: fresh.passkeys.map((p) => (p.id === pk.id ? { ...p, counter: n, lastUsedAt: this.iso() } : p)) });
      return true;
    } catch {
      return false;
    }
  }

  /* ----- sign-in ----- */

  /** Looks the same for an address with no account (a stable made-up passkey id), so the form can't find accounts. */
  async loginOptions(ip: string, emailIn: unknown): Promise<{ flow: string; options: PublicKeyCredentialRequestOptionsJSON } | No> {
    const g = await this.gate(ip);
    if (g) return g;
    const email = normalizeEmail(String(emailIn ?? ""));
    const a = validEmail(email) ? await this.store.byEmail(email) : null;
    const allow = a?.passkeys.length
      ? a.passkeys.map((p) => ({ id: p.id, ...(p.transports ? { transports: p.transports } : {}) }))
      : [{ id: createHmac("sha256", this.decoyKey).update(email).digest().subarray(0, 20).toString("base64url"), transports: ["internal", "hybrid"] }];
    const options = await generateAuthenticationOptions({ rpID: this.rp.rpID, allowCredentials: allow, userVerification: "required", timeout: 120_000 });
    return { flow: await this.newFlow({ challenge: options.challenge, purpose: "login", accountId: a?.id ?? null }), options };
  }

  async loginFinish(ip: string, flowId: unknown, response: AuthenticationResponseJSON): Promise<{ token: string; account: Account } | No> {
    const g = await this.gate(ip);
    if (g) return g;
    const f = await this.takeFlow(flowId, "login");
    const a = f?.accountId ? await this.store.byId(f.accountId) : null;
    if (!a || !f || !(await this.verifyAssertion(a, f.challenge, response))) {
      await this.guard.failed(ip);
      return no("That passkey wasn't accepted. Try again.", 401, "UNAUTHORIZED");
    }
    await this.guard.succeeded(ip);
    // A network this account hasn't used before: tell the person.
    const net = this.store.tag(`net:${networkOf(ip)}`);
    const fresh = (await this.store.byId(a.id)) ?? a;
    if (!fresh.networks.includes(net)) {
      await this.store.put({ ...fresh, networks: [...fresh.networks, net].slice(-20) });
      this.tell(fresh, "New sign-in to your Recieve account", `Someone signed in to ${fresh.email} with a passkey from a network this account hasn't used before (${ip}), at ${new Date(this.now()).toUTCString()}.`);
    }
    return { token: await this.startSession(fresh, "full"), account: fresh };
  }

  /* ----- sessions ----- */

  private async startSession(a: Account, kind: AppSession["kind"]): Promise<string> {
    const t = token();
    const now = this.now();
    await this.store.putSession(this.store.tag(`s:${t}`), { accountId: a.id, kind, created: now, seen: now });
    return t;
  }

  async session(t: string | undefined): Promise<AppSession | null> {
    if (!t || t.length > 100) return null;
    const k = this.store.tag(`s:${t}`);
    const s = await this.store.session(k);
    const now = this.now();
    if (!s) return null;
    if (now - s.seen > LIMITS.idleMs || now - s.created > (s.kind === "recovery" ? LIMITS.recoverySessionMs : LIMITS.maxMs)) {
      await this.store.dropSession(k);
      return null;
    }
    // Write the time seen at most once a minute, to keep every request from being a write.
    if (now - s.seen > MIN) await this.store.putSession(k, { ...s, seen: now });
    return s;
  }

  async signOut(t: string | undefined) {
    if (t && t.length <= 100) await this.store.dropSession(this.store.tag(`s:${t}`));
  }

  /** Ends every session of this account, this one included. */
  async signOutEverywhere(t: string | undefined): Promise<{ ok: true } | No> {
    const s = await this.session(t);
    if (!s) return no("Sign in again.", 401, "UNAUTHORIZED");
    await this.store.dropSessionsOf(s.accountId);
    return { ok: true };
  }

  /* ----- a fresh passkey touch ----- */

  async stepUpOptions(t: string | undefined): Promise<{ flow: string; options: PublicKeyCredentialRequestOptionsJSON } | No> {
    const s = await this.session(t);
    if (!s || s.kind !== "full") return no("Sign in again.", 401, "UNAUTHORIZED");
    const a = await this.store.byId(s.accountId);
    if (!a) return no("Sign in again.", 401, "UNAUTHORIZED");
    const options = await generateAuthenticationOptions({ rpID: this.rp.rpID, allowCredentials: a.passkeys.map((p) => ({ id: p.id, ...(p.transports ? { transports: p.transports } : {}) })), userVerification: "required", timeout: 120_000 });
    return { flow: await this.newFlow({ challenge: options.challenge, purpose: "step-up", accountId: a.id, session: this.store.tag(`s:${t}`) }), options };
  }

  async stepUpFinish(t: string | undefined, flowId: unknown, response: AuthenticationResponseJSON): Promise<{ proof: string } | No> {
    const s = await this.session(t);
    const f = await this.takeFlow(flowId, "step-up");
    if (!s || !f || f.session !== this.store.tag(`s:${t}`)) return no("Start again.", 401, "UNAUTHORIZED");
    const a = await this.store.byId(s.accountId);
    if (!a || !(await this.verifyAssertion(a, f.challenge, response))) return no("That passkey wasn't accepted.", 401, "UNAUTHORIZED");
    const proof = randomBytes(24).toString("base64url");
    await this.store.kvPut(`proof:${this.store.tag(proof)}`, { session: this.store.tag(`s:${t}`) }, this.now() + LIMITS.proofMs);
    return { proof };
  }

  /** True once per proof, only for the session that earned it, within two minutes. */
  async useProof(t: string | undefined, proof: unknown): Promise<boolean> {
    if (!t || typeof proof !== "string" || proof.length > 64) return false;
    const p = await this.store.kvTake<{ session: string }>(`proof:${this.store.tag(proof)}`, this.now());
    return !!p && p.session === this.store.tag(`s:${t}`);
  }

  /* ----- who may do what ----- */

  /**
   * The gate for every organisation request: a session, membership, the role,
   * and for sensitive actions a fresh passkey touch and no recovery under way.
   * Someone who isn't a member is told the organisation doesn't exist.
   */
  async authorize(t: string | undefined, orgId: string, action: Action, proof?: unknown): Promise<{ account: Account; member: Member; org: Org } | No> {
    const s = await this.session(t);
    if (!s) return no("Sign in again.", 401, "UNAUTHORIZED");
    if (s.kind !== "full") return no("Add a passkey first, then sign in with it.", 403, "FORBIDDEN");
    const [a, m, o] = await Promise.all([this.store.byId(s.accountId), this.store.member(orgId, s.accountId), this.store.org(orgId)]);
    if (!a) return no("Sign in again.", 401, "UNAUTHORIZED");
    if (!m || !o) return no("not found", 404, "NOT_FOUND");
    if (!can(m.role, action)) return no("Your role can't do that. Ask an owner or admin.", 403, "FORBIDDEN");
    if (SENSITIVE.has(action)) {
      if (a.recovery) return no("A recovery is under way on your account, so keys, addresses and payouts are locked until it ends. If you didn't start it, cancel it from the email we sent or from Security.", 403, "RECOVERY_PENDING");
      if (!(await this.useProof(t, proof))) return no("Confirm with your passkey first.", 403, "STEP_UP_REQUIRED");
    }
    return { account: a, member: m, org: o };
  }

  /** The signed-in person, their organisations and their role in each. */
  async me(t: string | undefined): Promise<{ account: Account; session: AppSession; orgs: { org: Org; role: Role }[] } | No> {
    const s = await this.session(t);
    const a = s ? await this.store.byId(s.accountId) : null;
    if (!s || !a) return no("Sign in again.", 401, "UNAUTHORIZED");
    const ms = await this.store.membershipsOf(a.id);
    const orgs = (await Promise.all(ms.map(async (m) => ({ org: await this.store.org(m.orgId), role: m.role })))).filter((x): x is { org: Org; role: Role } => !!x.org);
    return { account: a, session: s, orgs };
  }

  /* ----- more passkeys ----- */

  /** A full session needs a passkey touch; a recovery session doesn't, because adding a passkey is all it can do. */
  async addPasskeyOptions(t: string | undefined, proof: unknown): Promise<{ flow: string; options: PublicKeyCredentialCreationOptionsJSON } | No> {
    const s = await this.session(t);
    if (!s) return no("Sign in again.", 401, "UNAUTHORIZED");
    const a = await this.store.byId(s.accountId);
    if (!a) return no("Sign in again.", 401, "UNAUTHORIZED");
    if (s.kind === "full" && !(await this.useProof(t, proof))) return no("Confirm with your passkey first.", 403, "STEP_UP_REQUIRED");
    if (a.passkeys.length >= LIMITS.maxPasskeys) return no("This account has the most passkeys it can hold. Remove one first.");
    const options = await generateRegistrationOptions({
      rpName: this.rp.rpName,
      rpID: this.rp.rpID,
      userName: a.email,
      userDisplayName: a.email,
      userID: Buffer.from(a.userHandle, "base64url"),
      attestationType: "none",
      excludeCredentials: a.passkeys.map((p) => ({ id: p.id, ...(p.transports ? { transports: p.transports } : {}) })),
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
      timeout: 180_000,
    });
    return { flow: await this.newFlow({ challenge: options.challenge, purpose: "add-passkey", accountId: a.id, session: this.store.tag(`s:${t}`) }), options };
  }

  async addPasskeyFinish(ip: string, t: string | undefined, flowId: unknown, response: RegistrationResponseJSON, name: unknown): Promise<{ passkey: Passkey; endedRecovery: boolean } | No> {
    const s = await this.session(t);
    const f = await this.takeFlow(flowId, "add-passkey");
    if (!s || !f || f.session !== this.store.tag(`s:${t}`) || f.accountId !== s.accountId) return no("Start again.", 401, "UNAUTHORIZED");
    const pk = await this.verifyRegistration(f.challenge, response, name);
    const a = await this.store.byId(s.accountId);
    if (!a || !pk || a.passkeys.some((p) => p.id === pk.id)) return no("That passkey couldn't be saved. Try again.");
    if (s.kind === "recovery") {
      // Recovery ends here: the new passkey, the waiting recovery cleared, every session out.
      await this.store.put({ ...a, passkeys: [...a.passkeys, pk], recovery: null });
      await this.store.dropSessionsOf(a.id);
      this.tell(a, "Your Recieve account was recovered", `A passkey named "${pk.name}" was added to ${a.email} after the 72-hour recovery wait, from ${ip}. Every session was signed out.`);
      return { passkey: pk, endedRecovery: true };
    }
    await this.store.put({ ...a, passkeys: [...a.passkeys, pk] });
    this.tell(a, "A passkey was added to your Recieve account", `A passkey named "${pk.name}" was added to ${a.email} from ${ip}.`);
    return { passkey: pk, endedRecovery: false };
  }

  async removePasskey(t: string | undefined, proof: unknown, id: unknown): Promise<{ ok: true } | No> {
    const s = await this.session(t);
    if (!s || s.kind !== "full") return no("Sign in again.", 401, "UNAUTHORIZED");
    if (!(await this.useProof(t, proof))) return no("Confirm with your passkey first.", 403, "STEP_UP_REQUIRED");
    const a = await this.store.byId(s.accountId);
    if (!a || !a.passkeys.some((p) => p.id === id)) return no("That passkey isn't on this account.", 404, "NOT_FOUND");
    if (a.passkeys.length <= 1) return no("Add another passkey before removing your last one.");
    await this.store.put({ ...a, passkeys: a.passkeys.filter((p) => p.id !== id) });
    await this.store.dropSessionsOf(a.id, this.store.tag(`s:${t}`));
    this.tell(a, "A passkey was removed from your Recieve account", `A passkey was removed from ${a.email}. Other sessions were signed out.`);
    return { ok: true };
  }

  async newRecoveryCodes(t: string | undefined, proof: unknown): Promise<{ codes: string[] } | No> {
    const s = await this.session(t);
    if (!s || s.kind !== "full") return no("Sign in again.", 401, "UNAUTHORIZED");
    if (!(await this.useProof(t, proof))) return no("Confirm with your passkey first.", 403, "STEP_UP_REQUIRED");
    const a = await this.store.byId(s.accountId);
    if (!a) return no("Sign in again.", 401, "UNAUTHORIZED");
    const c = recoveryCodes();
    await this.store.put({ ...a, recoveryCodes: c.stored.map((h) => this.store.tag(`rc:${h}`)) });
    this.tell(a, "New Recieve recovery codes", `New recovery codes were made for ${a.email}. The old ones no longer work.`);
    return { codes: c.shown };
  }

  async setRecoveryContact(t: string | undefined, proof: unknown, emailIn: unknown): Promise<{ ok: true } | No> {
    const s = await this.session(t);
    if (!s || s.kind !== "full") return no("Sign in again.", 401, "UNAUTHORIZED");
    const next = emailIn === null || String(emailIn ?? "").trim() === "" ? null : normalizeEmail(String(emailIn));
    if (next !== null && !validEmail(next)) return no("That isn't an email address.");
    if (!(await this.useProof(t, proof))) return no("Confirm with your passkey first.", 403, "STEP_UP_REQUIRED");
    const a = await this.store.byId(s.accountId);
    if (!a) return no("Sign in again.", 401, "UNAUTHORIZED");
    if (next === a.email) return no("Use a different address from the one you sign in with.");
    await this.store.put({ ...a, recoveryContact: next });
    // The old contact hears too, so a quiet swap can't go unnoticed.
    this.tell({ ...a, recoveryContact: next }, "Your Recieve recovery contact changed", `The recovery contact for ${a.email} changed from ${a.recoveryContact ?? "none"} to ${next ?? "none"}.`, [a.recoveryContact]);
    return { ok: true };
  }

  /* ----- recovery: lost every passkey ----- */

  /** Sends an email code for recovery. The same answer whether or not there's an account. */
  async recoverCode(ip: string, emailIn: unknown): Promise<{ sent: string } | No> {
    const email = normalizeEmail(String(emailIn ?? ""));
    if (!validEmail(email)) return no("That isn't an email address.");
    const g = await this.gate(ip);
    if (g) return g;
    const a = await this.store.byEmail(email);
    if (a && !a.recovery) await this.sendCode(ip, email, "recover");
    return { sent: "If that address has an account, a code is on its way. It works for 10 minutes." };
  }

  /**
   * A recovery code and the email code start a 72-hour wait. Both addresses
   * hear at once, with a way to cancel. The person keeps the resume token to
   * finish after the wait.
   */
  async recoverStart(ip: string, emailIn: unknown, code: unknown, recoveryCode: unknown): Promise<{ resume: string; readyAt: string } | No> {
    const email = normalizeEmail(String(emailIn ?? ""));
    const account = `recover:${this.store.tag(email)}`;
    const g = await this.gate(ip, account);
    if (g) return g;
    const a = validEmail(email) ? await this.store.byEmail(email) : null;
    const rc = this.store.tag(`rc:${sha(cleanRecoveryCode(String(recoveryCode ?? "")))}`);
    const rcOk = !!a && a.recoveryCodes.some((h) => same(h, rc));
    // Check the email code whatever happens, so every wrong try uses one up.
    const codeOk = validEmail(email) ? await this.checkCode(email, "recover", String(code ?? "")) : false;
    if (!a || a.recovery || !rcOk || !codeOk) {
      await this.guard.failed(ip, account);
      return no("Those codes don't match.", 401, "UNAUTHORIZED");
    }
    await this.guard.succeeded(ip, account);
    const resume = token();
    const cancel = token();
    const readyAt = new Date(this.now() + LIMITS.recoveryWaitMs).toISOString();
    await this.store.put({ ...a, recoveryCodes: a.recoveryCodes.filter((h) => h !== rc), recovery: { startedAt: this.iso(), readyAt, tokenHash: this.store.tag(`resume:${resume}`), cancelHash: this.store.tag(`cancel:${cancel}`), ip } });
    // Each token points at its account only through a keyed hash.
    const keep = Date.parse(readyAt) + 7 * 24 * HOUR;
    await this.store.kvPut(`resume:${this.store.tag(`resume:${resume}`)}`, a.id, keep);
    await this.store.kvPut(`cancel:${this.store.tag(`cancel:${cancel}`)}`, a.id, keep);
    await this.store.audit({ at: this.iso(), action: "recovery started", by: a.id, ip });
    this.tell(
      a,
      "Someone started recovering your Recieve account",
      `Someone used a recovery code and an email code for ${a.email} from ${ip}. In 72 hours (${new Date(readyAt).toUTCString()}) they can add a passkey to the account. Until then keys, addresses and payouts are locked.\n\nIf this wasn't you, cancel it now: ${this.rp.origin}/recover/cancel#${cancel}`,
    );
    return { resume, readyAt };
  }

  /** After the wait: a session that can add a passkey and nothing else. */
  async recoverFinish(ip: string, resumeIn: unknown): Promise<{ token: string } | No> {
    const g = await this.gate(ip);
    if (g) return g;
    const resume = typeof resumeIn === "string" && resumeIn.length <= 64 ? resumeIn : "";
    const want = this.store.tag(`resume:${resume}`);
    const id = resume ? await this.store.kvGet<string>(`resume:${want}`, this.now()) : null;
    const found = id ? await this.store.byId(id) : null;
    const a = found?.recovery && same(found.recovery.tokenHash, want) ? found : null;
    if (!a || !a.recovery) {
      await this.guard.failed(ip);
      return no("This recovery was cancelled or isn't known.", 401, "UNAUTHORIZED");
    }
    if (Date.parse(a.recovery.readyAt) > this.now()) return no(`This recovery opens ${new Date(a.recovery.readyAt).toUTCString()}.`, 403, "RECOVERY_WAITING");
    return { token: await this.startSession(a, "recovery") };
  }

  /** From the link in the email: no sign-in needed, the link is the proof. */
  async recoverCancel(ip: string, cancelIn: unknown): Promise<{ ok: true } | No> {
    const g = await this.gate(ip);
    if (g) return g;
    const c = typeof cancelIn === "string" && cancelIn.length <= 64 ? cancelIn : "";
    const want = this.store.tag(`cancel:${c}`);
    const id = c ? await this.store.kvGet<string>(`cancel:${want}`, this.now()) : null;
    const found = id ? await this.store.byId(id) : null;
    const a = found?.recovery && same(found.recovery.cancelHash, want) ? found : null;
    if (!a) {
      await this.guard.failed(ip);
      return no("This link has already been used or the recovery is over.", 404, "NOT_FOUND");
    }
    return this.endRecovery(a, ip);
  }

  /** Signed in with a passkey: the real owner can cancel a recovery from Security. */
  async cancelRecovery(ip: string, t: string | undefined): Promise<{ ok: true } | No> {
    const s = await this.session(t);
    if (!s || s.kind !== "full") return no("Sign in again.", 401, "UNAUTHORIZED");
    const a = await this.store.byId(s.accountId);
    if (!a?.recovery) return no("There's no recovery under way.", 404, "NOT_FOUND");
    return this.endRecovery(a, ip);
  }

  private async endRecovery(a: Account, ip: string): Promise<{ ok: true }> {
    await this.store.put({ ...a, recovery: null });
    // Any recovery session that was opened ends too.
    await this.store.dropSessionsOf(a.id);
    await this.store.audit({ at: this.iso(), action: "recovery cancelled", by: a.id, ip });
    this.tell(a, "Recovery of your Recieve account was cancelled", `The recovery started for ${a.email} was cancelled from ${ip}. Make new recovery codes in Security: the one used is gone.`);
    return { ok: true };
  }

  /* ----- members ----- */

  async invite(ip: string, t: string | undefined, orgId: string, proof: unknown, emailIn: unknown, role: unknown): Promise<{ invited: string; expiresAt: string } | No> {
    const ok = await this.authorize(t, orgId, "members.manage", proof);
    if (isNo(ok)) return ok;
    const email = normalizeEmail(String(emailIn ?? ""));
    if (!validEmail(email)) return no("That isn't an email address.");
    if (!ROLES.includes(role as Role)) return no("Pick a role.");
    if (role === "owner" && ok.member.role !== "owner") return no("Only an owner can invite another owner.", 403, "FORBIDDEN");
    const n = await this.store.count(`n:invite:${orgId}`, 24 * HOUR, this.now());
    if (n > 50) return no("That's a lot of invitations for one day. Try again tomorrow.", 429, "RATE_LIMITED");
    const t2 = token();
    const expiresAt = new Date(this.now() + LIMITS.inviteMs).toISOString();
    await this.store.putInvite({ id: `inv_${randomBytes(8).toString("hex")}`, orgId, email, role: role as Role, tokenHash: this.store.tag(`invite:${t2}`), expiresAt, by: ok.account.id });
    await this.store.audit({ at: this.iso(), action: "member invited", by: ok.account.id, org: orgId, detail: `${email} as ${role}`, ip });
    this.send([email], `You're invited to ${ok.org.name} on Recieve`, `${ok.account.email} invited you to ${ok.org.name} on Recieve as ${role}. Sign in or sign up with this address, then open this link within 7 days:\n\n${this.rp.origin}/invite#${t2}`);
    return { invited: email, expiresAt };
  }

  /**
   * Joining needs a signed-in account with the invited address. The link alone
   * gets nobody in, and it can't be used by a different account.
   */
  async acceptInvite(ip: string, t: string | undefined, inviteToken: unknown): Promise<{ org: Org; role: Role } | No> {
    const s = await this.session(t);
    if (!s || s.kind !== "full") return no("Sign in again.", 401, "UNAUTHORIZED");
    const a = await this.store.byId(s.accountId);
    if (!a) return no("Sign in again.", 401, "UNAUTHORIZED");
    const tok = typeof inviteToken === "string" && inviteToken.length <= 64 ? inviteToken : "";
    const i = tok ? await this.store.takeInvite(this.store.tag(`invite:${tok}`)) : null;
    if (!i || Date.parse(i.expiresAt) < this.now()) return no("This invitation has expired or was already used. Ask for a new one.", 404, "NOT_FOUND");
    if (i.email !== a.email) {
      await this.store.putInvite(i); // not theirs to use up
      return no("This invitation is for a different address. Sign in with the address it was sent to.", 403, "FORBIDDEN");
    }
    const org = await this.store.org(i.orgId);
    if (!org) return no("This invitation has expired or was already used. Ask for a new one.", 404, "NOT_FOUND");
    if (!(await this.store.member(org.id, a.id))) await this.store.putMember({ orgId: org.id, accountId: a.id, role: i.role, addedAt: this.iso(), addedBy: i.by });
    await this.store.audit({ at: this.iso(), action: "member joined", by: a.id, org: org.id, detail: i.role, ip });
    return { org, role: i.role };
  }

  async setRole(ip: string, t: string | undefined, orgId: string, proof: unknown, accountId: string, role: unknown): Promise<{ ok: true } | No> {
    const ok = await this.authorize(t, orgId, "members.manage", proof);
    if (isNo(ok)) return ok;
    if (!ROLES.includes(role as Role)) return no("Pick a role.");
    const target = await this.store.member(orgId, accountId);
    if (!target) return no("not found", 404, "NOT_FOUND");
    // Only an owner can make or unmake an owner.
    if ((role === "owner" || target.role === "owner") && ok.member.role !== "owner") return no("Only an owner can change an owner.", 403, "FORBIDDEN");
    if (target.role === "owner" && role !== "owner" && (await this.store.members(orgId)).filter((m) => m.role === "owner").length <= 1) return no("Every organisation keeps at least one owner.");
    await this.store.putMember({ ...target, role: role as Role });
    await this.store.audit({ at: this.iso(), action: "role changed", by: ok.account.id, org: orgId, detail: `${accountId}: ${target.role} to ${role}`, ip });
    return { ok: true };
  }

  async removeMember(ip: string, t: string | undefined, orgId: string, proof: unknown, accountId: string): Promise<{ ok: true } | No> {
    const ok = await this.authorize(t, orgId, "members.manage", proof);
    if (isNo(ok)) return ok;
    const target = await this.store.member(orgId, accountId);
    if (!target) return no("not found", 404, "NOT_FOUND");
    if (target.role === "owner" && ok.member.role !== "owner") return no("Only an owner can remove an owner.", 403, "FORBIDDEN");
    if (target.role === "owner" && (await this.store.members(orgId)).filter((m) => m.role === "owner").length <= 1) return no("Every organisation keeps at least one owner.");
    await this.store.removeMember(orgId, accountId);
    await this.store.audit({ at: this.iso(), action: "member removed", by: ok.account.id, org: orgId, detail: `${accountId} (${target.role})`, ip });
    return { ok: true };
  }
}
