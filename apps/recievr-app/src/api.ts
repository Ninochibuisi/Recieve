/** The dashboard's only way to the server: same origin, cookie session, its own header on every change. */
import { browserSupportsWebAuthn, startAuthentication, startRegistration, type PublicKeyCredentialCreationOptionsJSON, type PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/browser";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export type Role = "owner" | "admin" | "developer" | "finance" | "viewer" | "cashier";
export type Limits = { level: { tier: "starter" | "basic" | "verified" | "enhanced"; perCheckoutCents: number; monthlyCents: number } | null; usedCents: number; raise: { at: string; monthlyCents: number } | null };
export type OrgRef = { id: string; name: string; mode: "test" | "live"; role: Role; review: ReviewStatus | null };
export type ReviewStatus = "draft" | "submitted" | "approved" | "declined";
export type Business = { legalName: string; country: string; website: string; sells: string; monthlyVolume: string; applicantRole: string };
export type Review = { status: ReviewStatus; business: Business | null; submittedAt: string | null; decidedAt: string | null; note: string | null };
export type Me = {
  email: string;
  session: "full" | "recovery";
  passkeys: { id: string; name: string; createdAt: string; lastUsedAt: string | null; backedUp: boolean }[];
  addSecondPasskey: boolean;
  recoveryCodesLeft: number;
  recoveryContact: string | null;
  recovery: { readyAt: string; startedAt: string } | null;
  password: boolean;
  authenticator: boolean;
  holdUntil: string | null;
  orgs: OrgRef[];
};
export type Project = {
  id: string;
  name: string;
  domain: string;
  webhookUrl: string;
  allowedOrigins: string[];
  keyId: string;
  restrictedKeys: { keyId: string; label: string; scopes: string[]; revoked: boolean }[];
  settlement: { chain: string; chainName: string; symbol: string; address: string };
  networkPayouts?: { chain: string; chainName: string; symbol: string; address: string | null; usableFrom: string | null }[];
  coinPayouts?: Record<string, { address: string; usableFrom: string } | null>;
  paused: boolean;
  useCase: UseCase | null;
  webhookCheckedAt: string | null;
  webhookEvents: string[] | null;
  webhookSecretChangedAt: string | null;
  createdAt: string | null;
  settings: { networks: string[] | null; checkoutMinutes: number | null; color: string | null; customerPaysFee: boolean; protect: { sendDays: number; checkDays: number } | null };
  /** This server has protected payments to offer. */
  canProtect: boolean;
  profile: { logo?: string; about?: string; instagram?: string; tiktok?: string; x?: string };
};
export type SalePage = { description?: string; photos: string[]; delivery?: boolean };
export type AlertPrefs = { paid: boolean; attention: boolean; webhooks: boolean };
export type ApiRequest = { id: string; at: string; method: string; path: string; status: number; ms: number; key: { kind: "secret" | "restricted"; keyId: string }; requestId: string };
export type Delivery = { id: string; type: string; sessionId: string | null; createdAt: string; status: "pending" | "delivered" | "dead" | "skipped"; attempts: number; sample: boolean; nextAt: string | null; problem: string | null };
export type PayLink = {
  id: string;
  url: string;
  amountCents: number;
  custom?: { minCents: number; maxCents: number };
  items?: { label: string; quantity: number; unitCents: number }[];
  expiresAt?: string;
  maxPayments?: number;
  paid?: number;
  label: string;
  reference: string;
  once: boolean;
  active: boolean;
  createdAt: string;
  opened: number;
  /** An invoice that reminds its customer until it's paid. The address is gone once reminding is over. */
  bill?: { to?: string; dueAt: string; sent: number[]; ended?: "paid" | "customer" | "business" | "done" };
  /** An invoice paid in parts, in order. */
  parts?: { label: string; amountCents: number; askedAt?: string; state: "later" | "due" | "paying" | "paid" }[];
  /** Where the next part will be emailed. */
  partsTo?: string;
  /** Opens on a page with photos and a description first. */
  page?: SalePage;
};
export type Plan = {
  id: string;
  label: string;
  amountCents: number;
  every: "week" | "month";
  customer: string;
  dueDays: number;
  nextAt: string;
  active: boolean;
  issued: number;
  maxInvoices?: number;
  invoices: { number: number; linkId: string; issuedAt: string; dueAt: string; state: "open" | "paid" | "overdue" }[];
};
export type NewPlan = { label: string; amountCents: number; every: "week" | "month"; customer: string; dueDays?: number; startAt?: string; maxInvoices?: number };
export type TillSale = { id: string; checkout_url: string; amountCents: number; saleCents: number; expiresAt: string; merchantName: string };
export type TillStatus = { state: "waiting" | "confirming" | "paid" | "short" | "expired" | "review"; amountCents: number; receivedCents?: number };
export type IncomeShare = { id: string; label: string; months: number; createdAt: string; expiresAt: string; url: string };
export type NewLink = {
  parts?: { label: string; amountCents: number }[];
  label: string;
  dueAt?: string;
  once?: boolean;
  amountCents?: number;
  reference?: string;
  custom?: { minCents: number; maxCents: number };
  items?: { label: string; quantity: number; unitCents: number }[];
  expiresAt?: string;
  maxPayments?: number;
  sendTo?: string;
  page?: SalePage;
};
export type UseCase = "sales" | "store" | "invoices" | "subscriptions" | "donations" | "platform" | "custom";
export type ProjectDetail = {
  project: Project;
  sessions: { id: string; reference: string; amountCents: number; state: string; createdAt: string }[];
  balances: { chain: string; chainName: string; symbol: string; decimals: number | null; available: string; reserved: string }[];
  payouts: { id: string; status: string; chain: string; symbol: string; to: string; amountCents: number | null; reference: string; createdAt: string }[];
};
export type Coin = { symbol: string; chain: string; chainName: string; decimals: number };
export type Customer = { id?: string; email?: string; name?: string };
/** A sale just now, for the pop-up. */
export type Sale = { id: string; project: string; reference: string; amountCents: number; at: string };
/** Taken by card: whose page, and whether any of it went back. */
export type CardMoney = { provider: string; amountCents: number; refundedCents: number; disputed: boolean };
export type CardSettings = { providers: { id: string; name: string; help: string; state: "off" | "on" | "broken"; since: string | null }[]; disputes: { paid: number; disputed: number; warn: boolean } };
/** A protected payment: the money waits in the contract until the buyer has the order. */
export type HoldMoney = { stage: "held" | "sent" | "disputed" | "paid" | "returned"; sendBy: string; objectBy: string | null; tracking: string | null; notes: { from: "buyer" | "shop"; text: string; at: string }[]; returnedCents: number };
export type PaymentRow = { id: string; reference: string; amountCents: number; priceCents: number; state: string; createdAt: string; coin: Coin | null; card: CardMoney | null; receivedCents: number | null; linkId: string | null; customer: Customer | null; refundedCents: number; feeCents: number; settledAt: string | null };
export type RefundRow = { id: string; amountCents: number; to: string; chain: string; chainName: string; symbol: string; amount: string; decimals: number | null; status: "asking" | "waiting" | "confirmed" | "cancelled"; tx: Tx | null; createdAt: string; confirmedAt: string | null };
export type Tx = { hash: string; url: string | null };
export type PaymentRecord = {
  id: string;
  reference: string;
  state: string;
  createdAt: string;
  expiresAt: string;
  priceCents: number;
  customerFeeCents: number;
  amountCents: number;
  receivedCents: number | null;
  linkId: string | null;
  coin: Coin | null;
  card: CardMoney | null;
  hold: HoldMoney | null;
  quotedAmount: string | null;
  how: "address" | "wallet" | "local" | null;
  depositAddress: string | null;
  payTo: string | null;
  settlesIn: Coin | null;
  deposits: (Tx & { amount: string; confirmations: number; counted: boolean; from: string[] })[];
  walletPayments: (Tx & { from: string; amount: string; counted: boolean })[];
  sentToYou: (Tx & { to: string; amount: string; confirmations: number })[];
  sentPending: Tx[];
  duplicates: Tx[];
  paidTwiceByCard: boolean;
  payer: { name: string; country: string; at: string } | null;
  customer: Customer | null;
  /** There are buyer details this person's role can't see. */
  privateDetails?: boolean;
  delivery: { name: string; contact: string; address: string } | null;
  refundedCents: number;
  refundable: number;
  refunds: RefundRow[];
  history: { at: string; event: string; state: string }[];
  webhooks: { id: string; type: string; createdAt: string; status: "pending" | "delivered" | "dead" | "skipped"; attempts: number }[];
};
export type Member = { id: string; email: string; role: Role; addedAt: string };
export type NewProject = { name: string; domain?: string; webhookUrl?: string; allowedOrigins?: string[]; chain: string; symbol: string; address: string; referralCode?: string; useCase?: UseCase };

export type SignInStep = { flow: string; next: "email" | "authenticator" | "passkey"; sent?: string; options?: PublicKeyCredentialRequestOptionsJSON };
export type StepUpMethod = "passkey" | "authenticator" | "email";

/** The confirm dialog registers itself here; it resolves with a proof or rejects as cancelled. */
let askCode: (methods: ("authenticator" | "email")[]) => Promise<string> = () => Promise.reject(Object.assign(new Error("cancelled"), { name: "AbortError" }));
export const whenCodeNeeded = (fn: typeof askCode) => (askCode = fn);

/** Test mode inside the live dashboard: project calls go to the test server through the live one. */
let testing = false;
export const setTesting = (on: boolean) => (testing = on);
export const isTesting = () => testing;
const TEST_ROUTE = /^\/(me|options|orgs\/[^/]+\/(projects|pulse))(\/|$)/;

let onSignedOut: () => void = () => {};
export const whenSignedOut = (fn: () => void) => (onSignedOut = fn);

/** When someone last touched this page. What it asks for by itself after that mustn't keep them signed in. */
let touched = Date.now();
for (const e of ["pointerdown", "keydown", "scroll", "touchstart"]) addEventListener(e, () => (touched = Date.now()), { passive: true, capture: true });
const away = (): Record<string, string> => (Date.now() - touched > 60_000 ? { "x-recievr-away": "1" } : {});

async function call<T>(method: "GET" | "POST", path: string, body?: unknown, work?: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/app/api${testing && TEST_ROUTE.test(path) ? `/test${path}` : path}`, {
      method,
      credentials: "same-origin",
      headers: { ...away(), ...(method === "POST" ? { "content-type": "application/json", "x-recievr-app": "1", ...(work ? { "x-recievr-work": work } : {}) } : {}) },
      body: body === undefined ? (method === "POST" ? "{}" : null) : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "OFFLINE", "Can't reach Recievr. Check your connection and try again.");
  }
  const data = (await res.json().catch(() => null)) as { error?: { code: string; message: string; challenge?: string; bits?: number } } | null;
  // The server wants a moment of work from this browser first: do it once, then ask again.
  if (res.status === 428 && !work && data?.error?.challenge && typeof data.error.bits === "number" && data.error.bits <= 24) {
    const { solveWork } = await import("./work");
    const challenge = data.error.challenge;
    return call<T>(method, path, body, `${challenge}:${await solveWork(challenge, data.error.bits)}`);
  }
  if (!res.ok) {
    if (res.status === 401 && path !== "/me" && !path.startsWith("/signup") && !path.startsWith("/login") && !path.startsWith("/recover")) onSignedOut();
    throw new ApiError(res.status, data?.error?.code ?? "ERROR", data?.error?.message ?? "Something went wrong. Try again.");
  }
  return data as T;
}

type Flow<O> = { flow: string; options: O };

/** Did the person close the passkey prompt? Then say nothing alarming. */
export const cancelled = (e: unknown) => e instanceof Error && (e.name === "NotAllowedError" || e.name === "AbortError");
export const passkeysWork = () => browserSupportsWebAuthn();

export function deviceName(): string {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android phone";
  if (/Mac/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "Windows PC";
  return "Passkey";
}

export const api = {
  me: () => call<Me>("GET", "/me"),

  /* sign-up */
  signupStart: (email: string) => call<{ sent: string }>("POST", "/signup/start", { email }),
  signupVerify: (email: string, code: string) => call<{ ticket: string }>("POST", "/signup/verify", { email, code }),
  async signupPasskey(ticket: string, orgName: string) {
    const o = await call<Flow<PublicKeyCredentialCreationOptionsJSON>>("POST", "/signup/passkey/options", { ticket, ...(orgName ? { orgName } : {}) });
    const response = await startRegistration({ optionsJSON: o.options });
    return call<{ email: string; org: { id: string; name: string; mode: "test" | "live" }; recoveryCodes: string[] }>("POST", "/signup/passkey/finish", { ticket, flow: o.flow, response, name: deviceName() });
  },

  /* sign-in */
  signupPassword: (ticket: string, password: string, orgName: string) =>
    call<{ email: string; org: { id: string; name: string; mode: "test" | "live" }; recoveryCodes: string[] }>("POST", "/signup/password", { ticket, password, ...(orgName ? { orgName } : {}) }),
  signInPassword: (email: string, password: string) => call<SignInStep>("POST", "/signin/password", { email, password }),
  async signInPasskeyStep(step: SignInStep) {
    const response = await startAuthentication({ optionsJSON: step.options! });
    return call<{ done: true; email: string }>("POST", "/signin/passkey", { flow: step.flow, response });
  },
  signInEmailInstead: (flow: string) => call<SignInStep>("POST", "/signin/email-instead", { flow }),
  signInCode: (flow: string, code: string) => call<{ done: true; email: string }>("POST", "/signin/code", { flow, code }),
  signInLink: (link: string) => call<{ done: true; email: string }>("POST", "/signin/link", { link }),
  resetCode: (email: string) => call<{ sent: string }>("POST", "/reset/code", { email }),
  reset: (email: string, code: string, password: string, authCode: string) => call<{ ok: true; lockedUntil: string }>("POST", "/reset", { email, code, password, ...(authCode ? { authCode } : {}) }),
  stepUpEmail: () => call<{ sent: string }>("POST", "/step-up/email"),
  stepUpCode: (method: "authenticator" | "email", code: string) => call<{ proof: string }>("POST", "/step-up/code", { method, code }),
  setPassword: (password: string | null, proof: string) => call<{ ok: true }>("POST", "/security/password", { password, proof }),
  totpStart: (proof: string) => call<{ secret: string; otpauth: string }>("POST", "/security/authenticator/start", { proof }),
  totpFinish: (code: string) => call<{ ok: true }>("POST", "/security/authenticator/finish", { code }),
  totpRemove: (proof: string) => call<{ ok: true }>("POST", "/security/authenticator/remove", { proof }),

  async signIn(email: string) {
    const o = await call<Flow<PublicKeyCredentialRequestOptionsJSON>>("POST", "/login/options", { email });
    const response = await startAuthentication({ optionsJSON: o.options });
    return call<{ email: string; addSecondPasskey: boolean }>("POST", "/login/finish", { flow: o.flow, response });
  },
  signOut: () => call<{ ok: true }>("POST", "/logout"),
  signOutEverywhere: () => call<{ ok: true }>("POST", "/logout-everywhere"),

  /** A fresh passkey touch, good for one change within two minutes. */
  /** Confirms it's the signed-in person: their passkey when they have one, otherwise a code (asked for in a dialog). */
  async proof(): Promise<string> {
    // Test coins only, and they're signed in on live: nothing to confirm.
    if (testing) return "test-mode-no-proof";
    const o = await call<{ methods: StepUpMethod[]; flow?: string; options?: PublicKeyCredentialRequestOptionsJSON }>("POST", "/step-up/options");
    if (o.flow && o.options && passkeysWork()) {
      try {
        const response = await startAuthentication({ optionsJSON: o.options });
        return (await call<{ proof: string }>("POST", "/step-up/finish", { flow: o.flow, response })).proof;
      } catch (e) {
        if (!cancelled(e) || o.methods.length < 2) throw e;
      }
    }
    return askCode(o.methods.filter((m): m is "authenticator" | "email" => m !== "passkey"));
  },

  /* security */
  async addPasskey(proof?: string) {
    const o = await call<Flow<PublicKeyCredentialCreationOptionsJSON>>("POST", "/security/passkeys/options", proof ? { proof } : {});
    const response = await startRegistration({ optionsJSON: o.options });
    return call<{ passkey: { id: string; name: string }; signInAgain: boolean }>("POST", "/security/passkeys/finish", { flow: o.flow, response, name: deviceName() });
  },
  removePasskey: (id: string, proof: string) => call<{ ok: true }>("POST", "/security/passkeys/remove", { id, proof }),
  newRecoveryCodes: (proof: string) => call<{ codes: string[] }>("POST", "/security/recovery-codes", { proof }),
  setRecoveryContact: (email: string | null, proof: string) => call<{ ok: true }>("POST", "/security/recovery-contact", { email, proof }),
  cancelMyRecovery: () => call<{ ok: true }>("POST", "/security/recovery/cancel"),

  /* recovery */
  recoverCode: (email: string) => call<{ sent: string }>("POST", "/recover/code", { email }),
  recoverStart: (email: string, code: string, recoveryCode: string) => call<{ resume: string; readyAt: string }>("POST", "/recover/start", { email, code, recoveryCode }),
  recoverFinish: (resume: string) => call<{ session: "recovery" }>("POST", "/recover/finish", { resume }),
  recoverCancel: (cancel: string) => call<{ ok: true }>("POST", "/recover/cancel", { cancel }),

  options: () => call<{ mode: "test" | "live"; otherDashboard: string | null; testMode?: boolean; volumes: string[]; publicUrl: string | null; settlement: { chain: string; chainName: string; symbol: string }[]; networks: { id: string; name: string }[] }>("GET", "/options"),
  webhooks: (org: string, id: string) => call<{ deliveries: Delivery[] }>("GET", `/orgs/${org}/projects/${id}/webhooks`),
  resendWebhook: (org: string, id: string, event: string) => call<{ ok: true }>("POST", `/orgs/${org}/projects/${id}/webhooks/${event}/resend`),
  links: (org: string, id: string) => call<{ links: PayLink[] }>("GET", `/orgs/${org}/projects/${id}/links`),
  makeLink: (org: string, id: string, l: NewLink) => call<{ link: PayLink; emailed?: { sent: boolean; error?: string } }>("POST", `/orgs/${org}/projects/${id}/links`, l),
  setLinkPage: (org: string, id: string, link: string, page: SalePage) => call<{ link: PayLink }>("POST", `/orgs/${org}/projects/${id}/links/${link}/page`, page),
  addImage: (org: string, id: string, data: string) => call<{ id: string }>("POST", `/orgs/${org}/projects/${id}/images`, { data }),
  image: (org: string, id: string, img: string) => call<{ data: string }>("GET", `/orgs/${org}/projects/${id}/images/${img}`),
  setProfile: (org: string, id: string, p: Project["profile"]) => call<{ project: Project }>("POST", `/orgs/${org}/projects/${id}/profile`, p),
  incomeShares: (org: string, id: string) => call<{ shares: IncomeShare[] }>("GET", `/orgs/${org}/projects/${id}/income-shares`),
  shareIncome: (org: string, id: string, b: { label: string; months: number; days: number }, proof: string) => call<{ share: IncomeShare }>("POST", `/orgs/${org}/projects/${id}/income-shares`, { ...b, proof }),
  unshareIncome: (org: string, id: string, share: string) => call<{ ok: true }>("POST", `/orgs/${org}/projects/${id}/income-shares/${share}/off`, {}),
  askNextPart: (org: string, id: string, link: string, b: { sendTo?: string; dueAt?: string }) => call<{ link: PayLink; emailed?: { sent: boolean; error?: string } }>("POST", `/orgs/${org}/projects/${id}/links/${link}/next-part`, b),
  stopReminders: (org: string, id: string, link: string) => call<{ link: PayLink }>("POST", `/orgs/${org}/projects/${id}/links/${link}/stop-reminders`, {}),
  proofLink: (org: string, id: string, sid: string) => call<{ url: string }>("POST", `/orgs/${org}/projects/${id}/payments/${sid}/proof`, {}),
  plans: (org: string, id: string) => call<{ plans: Plan[] }>("GET", `/orgs/${org}/projects/${id}/plans`),
  makePlan: (org: string, id: string, b: NewPlan) => call<{ plan: Plan }>("POST", `/orgs/${org}/projects/${id}/plans`, b),
  cancelPlan: (org: string, id: string, plan: string) => call<{ plan: Plan }>("POST", `/orgs/${org}/projects/${id}/plans/${plan}/cancel`, {}),
  tillStart: (org: string, id: string, b: { amountCents: number; note?: string }) => call<{ sale: TillSale }>("POST", `/orgs/${org}/projects/${id}/till`, b),
  tillStatus: (org: string, id: string, sale: string) => call<{ sale: TillStatus }>("GET", `/orgs/${org}/projects/${id}/till/${sale}`),
  setLinkActive: (org: string, id: string, link: string, active: boolean) => call<{ link: PayLink }>("POST", `/orgs/${org}/projects/${id}/links/${link}/active`, { active }),
  saveSettings: (org: string, id: string, s: { networks?: string[]; checkoutMinutes?: number; color?: string; customerPaysFee?: boolean; protect?: { sendDays: number; checkDays: number } }) => call<{ project: Project }>("POST", `/orgs/${org}/projects/${id}/settings`, s),

  /* organisations */
  acceptInvite: (token: string) => call<{ org: { id: string; name: string }; role: Role }>("POST", "/invites/accept", { token }),
  members: (org: string) => call<{ members: Member[]; invites: { email: string; role: Role; expiresAt: string }[] }>("GET", `/orgs/${org}/members`),
  invite: (org: string, email: string, role: Role, proof: string) => call<{ invited: string }>("POST", `/orgs/${org}/invites`, { email, role, proof }),
  setRole: (org: string, id: string, role: Role, proof: string) => call<{ ok: true }>("POST", `/orgs/${org}/members/${id}/role`, { role, proof }),
  removeMember: (org: string, id: string, proof: string) => call<{ ok: true }>("POST", `/orgs/${org}/members/${id}/remove`, { proof }),
  review: (org: string) => call<{ mode: "test" | "live"; review: Review | null }>("GET", `/orgs/${org}/review`),
  limits: (org: string) => call<Limits>("GET", `/orgs/${org}/limits`),
  raiseLimits: (org: string, monthlyCents: number, note: string, proof: string) => call<{ raise: { at: string; monthlyCents: number } }>("POST", `/orgs/${org}/limits/raise`, { monthlyCents, note, proof }),
  saveReview: (org: string, business: Business, submit: boolean, proof: string) => call<{ review: Review }>("POST", `/orgs/${org}/review`, { business, submit, proof }),
  pulse: (org: string) => call<{ paid: Sale[]; look: (Omit<Sale, "at"> & { state: string })[] }>("GET", `/orgs/${org}/pulse`),
  projects: (org: string) => call<Project[]>("GET", `/orgs/${org}/projects`),
  payments: (org: string, id: string) => call<{ payments: PaymentRow[] }>("GET", `/orgs/${org}/projects/${id}/payments`),
  payment: (org: string, id: string, sid: string) => call<{ payment: PaymentRecord }>("GET", `/orgs/${org}/projects/${id}/payments/${sid}`),
  project: (org: string, id: string) => call<ProjectDetail>("GET", `/orgs/${org}/projects/${id}`),
  createProject: (org: string, p: NewProject, proof: string) => call<{ project: Project; apiKey: string; webhookSecret: string }>("POST", `/orgs/${org}/projects`, { ...p, proof }),
  setUseCase: (org: string, id: string, useCase: UseCase) => call<{ project: Project }>("POST", `/orgs/${org}/projects/${id}/use-case`, { useCase }),
  setWebhook: (org: string, id: string, webhookUrl: string, proof: string) => call<{ project: Project }>("POST", `/orgs/${org}/projects/${id}/webhook`, { webhookUrl, proof }),
  testWebhook: (org: string, id: string) => call<{ delivered: boolean; status: number; problem: string | null; eventId: string; ms: number }>("POST", `/orgs/${org}/projects/${id}/webhook/test`),
  setNetworkPayouts: (org: string, id: string, chains: string[], address: string, proof: string) => call<Project>("POST", `/orgs/${org}/projects/${id}/network-payouts`, { chains, address, proof }),
  removeNetworkPayout: (org: string, id: string, chain: string, proof: string) => call<Project>("POST", `/orgs/${org}/projects/${id}/network-payouts/remove`, { chain, proof }),
  cards: (org: string, id: string) => call<{ cards: CardSettings | null }>("GET", `/orgs/${org}/projects/${id}/cards`),
  connectCards: (org: string, id: string, provider: string, key: string, proof: string) => call<{ cards: CardSettings | null }>("POST", `/orgs/${org}/projects/${id}/cards`, { provider, key, proof }),
  removeCards: (org: string, id: string, provider: string, proof: string) => call<{ cards: CardSettings | null }>("POST", `/orgs/${org}/projects/${id}/cards/remove`, { provider, proof }),
  markSent: (org: string, id: string, sid: string, tracking: string) => call<{ ok: true }>("POST", `/orgs/${org}/projects/${id}/payments/${sid}/sent`, { tracking }),
  sayToBuyer: (org: string, id: string, sid: string, text: string) => call<{ ok: true }>("POST", `/orgs/${org}/projects/${id}/payments/${sid}/say`, { text }),
  setCoinPayout: (org: string, id: string, chain: string, address: string, proof: string) => call<Project>("POST", `/orgs/${org}/projects/${id}/coin-payout`, { chain, address, proof }),
  rotateKey: (org: string, id: string, proof: string) => call<{ apiKey: string }>("POST", `/orgs/${org}/projects/${id}/rotate-key`, { proof }),
  newRestrictedKey: (org: string, id: string, label: string, scopes: string[], proof: string) => call<{ key: string; key_id: string; scopes: string[] }>("POST", `/orgs/${org}/projects/${id}/restricted-keys`, { label, scopes, proof }),
  revokeRestrictedKey: (org: string, id: string, keyId: string, proof: string) => call<{ project: Project }>("POST", `/orgs/${org}/projects/${id}/restricted-keys/revoke`, { keyId, proof }),
  setWebhookEvents: (org: string, id: string, events: string[], proof: string) => call<{ project: Project }>("POST", `/orgs/${org}/projects/${id}/webhook/events`, { events, proof }),
  sampleWebhook: (org: string, id: string, type: string) => call<{ delivered: boolean; status: number; problem: string | null; eventId: string; ms: number }>("POST", `/orgs/${org}/projects/${id}/webhook/sample`, { type }),
  newWebhookSecret: (org: string, id: string, proof: string) => call<{ webhookSecret: string; project: Project }>("POST", `/orgs/${org}/projects/${id}/webhook/secret`, { proof }),
  startRefund: (org: string, id: string, sessionId: string, amountCents: number, to: string | null, proof: string) => call<{ refund: RefundRow; askUrl: string | null }>("POST", `/orgs/${org}/projects/${id}/refunds`, { sessionId, amountCents, ...(to ? { to } : {}), proof }),
  refundLink: (org: string, id: string, sessionId: string, refundId: string, proof: string) => call<{ askUrl: string }>("POST", `/orgs/${org}/projects/${id}/refunds/link`, { sessionId, refundId, proof }),
  confirmRefund: (org: string, id: string, sessionId: string, refundId: string, txHash: string, proof: string) => call<{ status: "confirmed" | "not_found" | "not_final" | "wrong"; problem: string | null }>("POST", `/orgs/${org}/projects/${id}/refunds/confirm`, { sessionId, refundId, txHash, proof }),
  cancelRefund: (org: string, id: string, sessionId: string, refundId: string, proof: string) => call<{ ok: true }>("POST", `/orgs/${org}/projects/${id}/refunds/cancel`, { sessionId, refundId, proof }),
  alerts: (org: string) => call<{ alerts: AlertPrefs }>("GET", `/orgs/${org}/alerts`),
  setAlerts: (org: string, a: AlertPrefs) => call<{ alerts: AlertPrefs }>("POST", `/orgs/${org}/alerts`, a),
  requests: (org: string, id: string) => call<{ requests: ApiRequest[] }>("GET", `/orgs/${org}/projects/${id}/requests`),
};
