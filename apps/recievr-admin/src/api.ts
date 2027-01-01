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

export type Project = {
  id: string;
  name: string;
  domain: string;
  webhookUrl: string;
  allowedOrigins: string[];
  keyId: string;
  restrictedKeys?: { keyId: string; label: string; scopes: string[]; createdAt: string; revoked: boolean }[];
  referredBy?: string | null;
  webhookSecrets: number;
  settlement: { chain: string; chainName: string; symbol: string; address: string; usableFrom: string };
  freshAddresses: boolean;
  paused: boolean;
  receiptInvite: boolean;
  createdAt: string | null;
  payments30d?: number;
  lastPaymentAt?: string | null;
};

export type Revenue = { payments: number; totals: { chain: string; symbol: string; inTreasury: string; waiting: string; moving: string }[] };

export type Outflows = { paused: boolean; reason: string; since: string | null; by: string | null; waitingOn: string[] };

export type SessionRow = { id: string; reference: string; amountCents: number; state: string; createdAt: string; paidWith: { chain: string; symbol: string; mode: string } | null; txHash: string | null };
export type PayoutRow = { id: string; status: string; chain: string; symbol: string; to: string; amountCents: number; reference: string; createdAt: string; txHash: string | null; failure: string | null };
export type Delivery = { id: string; type: string; created: number; status: "pending" | "delivered" | "dead" | "skipped"; attempts: number; lastError: string | null };
export type Detail = {
  project: Project;
  sessions: SessionRow[];
  balances: { chain: string; token: string; symbol: string; available: string; reserved: string }[];
  payouts: PayoutRow[];
  destinations: { id: string; chain: string; symbol: string; address: string; label?: string; usableFrom: string }[];
  approvalKeySet: boolean;
  deliveries: Delivery[];
};
export type PeopleStats = {
  businesses: number;
  liveBusinesses: number;
  withProjects: number;
  people: number;
  withPasskey: number;
  suspended: number;
  newPeople7d: number;
  newBusinesses7d: number;
  reviewsWaiting: number;
  daily: { day: string; people: number; businesses: number }[];
};
export type Checks = { held: number; failed: number; unconfirmed: number; payoutsWaiting: number; webhooksFailing: number; reports: number; disputes?: number; pausedProjects: number };
export type Overview = {
  checks: Checks;
  /** Only on the live server, where businesses and people are kept. */
  people: PeopleStats | null;
  projects: number;
  paused: number;
  payments24h: number;
  settled7dCents: number;
  open: number;
  attention: { project: string; projectName: string; kind: string; id: string; note: string; at: string }[];
  daily: { day: string; cents: number }[];
  satisfaction: { score: number; average: number; answers: number } | null;
};
export type CustomerReport = {
  id: string;
  session: string;
  project: string;
  projectName: string;
  reference: string;
  amountCents: number;
  state: string;
  at: string;
  category: "not_showing" | "wrong_amount" | "wrong_coin" | "other";
  outcome: string;
  txHash: string | null;
  chain: string | null;
  chainName: string | null;
  message: string | null;
  contact: string | null;
  paidWith: { chainName: string; symbol: string; mode: string } | null;
  depositAddress: string | null;
  deposits: { txHash: string; amount: string; depth: number; succeeded: boolean }[];
  earlier: { at: string; outcome: string; resolved: string | null }[];
};
export type Dispute = {
  id: string;
  /** other_account: paid from someone else's account. unclear: something didn't match. unconfirmed: nothing seen arriving. */
  kind: "other_account" | "unclear" | "unconfirmed";
  why: string | null;
  openedAt: string;
  shop: { id: string; name: string; reference: string } | null;
  buyer: string;
  cents: number;
  penaltyCents: number;
  currency: string;
  amount: string;
  code: string;
  account: { method: string; bank: string; number: string; holder: string };
  claimedAt: string | null;
  arrived: { amount: string; currency: string; sender: string; text: string; at: string; source: "bank" | "partner" } | null;
  checks: { amount: boolean; name: "yes" | "no" | "unsure"; code: boolean } | null;
  partner: { name: string; done: number; missed: number; lost: number; status: string } | null;
  held: boolean;
  decideFrom: string | null;
  canDecide: boolean;
  returnsAt: string | null;
  canConfirm: boolean;
  decision: { at: string; by: string; to: "shop" | "partner"; why: string } | null;
  call: { chain: string; to: string; data: string } | null;
  history: { at: string; what: string }[];
};
/** A protected payment its buyer says is wrong. */
export type HeldOrder = { id: string; amountCents: number; shop: { id: string; name: string; reference: string }; tracking: string | null; notes: { from: "buyer" | "shop"; text: string; at: string }[]; openedAt: string; decideFrom: string; returnsAt: string; canDecide: boolean; decision: { by: string; why: string; toShopBps: number; at: string } | null; call?: { chain: string; to: string; data: string } };
export type Activity = { at: string; action: string; by?: string; project?: string; detail?: string; ip: string };
export type NewProject = { name: string; domain: string; webhookUrl: string; allowedOrigins: string[]; chain: string; symbol: string; address: string };

let onSignedOut: () => void = () => {};
export const whenSignedOut = (fn: () => void) => (onSignedOut = fn);

/** When someone last touched this page. What it asks for by itself after that mustn't keep them signed in. */
let touched = Date.now();
for (const e of ["pointerdown", "keydown", "scroll", "touchstart"]) addEventListener(e, () => (touched = Date.now()), { passive: true, capture: true });
const away = (): Record<string, string> => (Date.now() - touched > 60_000 ? { "x-recievr-away": "1" } : {});

async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/admin/api${path}`, {
      method,
      credentials: "same-origin",
      headers: { ...away(), ...(method === "POST" ? { "content-type": "application/json", "x-recievr-admin": "1" } : {}) },
      body: body === undefined ? (method === "POST" ? "{}" : null) : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "NETWORK", "Can't reach the server. Check your connection.");
  }
  const data = (await res.json().catch(() => null)) as { error?: { code: string; message: string } } | null;
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith("/login") && data?.error?.message === "Sign in again.") onSignedOut();
    throw new ApiError(res.status, data?.error?.code ?? "ERROR", data?.error?.message ?? "Something went wrong.");
  }
  return data as T;
}

export type Approver = { name: string; credentialId: string; publicKey: string; rpId: string; origin: string };
export type HeldPayout = { id: string; reason: string; summary: Record<string, string>; createdAt: string; expiresAt: string; challenge: string };
export type Approvals = { available: boolean; approvals: HeldPayout[]; credentials: string[]; rpId: string | null };
export type Me = { signedIn: false } | { signedIn: true; mode: "full" | "recovery"; email: string; testServer?: boolean; disputes?: boolean; partners?: boolean };
export type Security = { email: string; recoveryEmail: string | null; passkeys: { id: string; name: string; createdAt: string; lastUsedAt: string | null; synced: boolean; approver: Approver | null }[]; recoveryCodesLeft: number; otherOwners: string[]; alerts: boolean };

/* ---------- passkeys ---------- */

/** Plain words for what browsers throw when a passkey prompt doesn't finish. */
function passkeyError(e: unknown): ApiError {
  if (e instanceof ApiError) return e;
  const name = (e as { name?: string })?.name;
  if (name === "NotAllowedError" || name === "AbortError") return new ApiError(0, "CANCELLED", "The passkey prompt was closed or timed out. Try again.");
  if (name === "InvalidStateError") return new ApiError(0, "EXISTS", "This device already has a passkey here. Use another device or security key.");
  if (name === "SecurityError") return new ApiError(0, "ORIGIN", "Passkeys only work on the dashboard's own address.");
  return new ApiError(0, "PASSKEY", "This browser couldn't use a passkey. Try another browser or device.");
}
type Req = { flow: string; options: PublicKeyCredentialRequestOptionsJSON };
type Reg = { flow: string; options: PublicKeyCredentialCreationOptionsJSON };
async function touch(opts: Req) {
  try {
    return await startAuthentication({ optionsJSON: opts.options });
  } catch (e) {
    throw passkeyError(e);
  }
}
async function create(opts: Reg) {
  try {
    return await startRegistration({ optionsJSON: opts.options });
  } catch (e) {
    throw passkeyError(e);
  }
}
export const passkeysWork = () => browserSupportsWebAuthn();

export type BusinessReview = {
  id: string;
  name: string;
  owners: string[];
  projects: number;
  createdAt: string;
  status: "submitted" | "approved" | "declined";
  business: { legalName: string; country: string; website: string; sells: string; monthlyVolume: string; applicantRole: string } | null;
  submittedAt: string | null;
  decidedAt: string | null;
  decidedBy: string | null;
  note: string | null;
  level: { tier: Tier; perCheckoutCents: number; monthlyCents: number; setAt: string; setBy: string } | null;
  raise: { at: string; by: string; monthlyCents: number; note: string } | null;
};
export type Tier = "starter" | "basic" | "verified" | "enhanced";

export type DirectoryEntry = {
  id: string;
  name: string;
  legalName: string | null;
  country: string | null;
  status: "draft" | "submitted" | "approved" | "declined" | null;
  level: Tier | null;
  projects: number;
  paused: boolean;
  createdAt: string;
  people: { id: string; email: string; role: string; suspended: boolean; passkeys: number; authenticator: boolean }[];
};

export type Account = { method: string; bank: string; number: string; holder: string };
export type Partner = { id: string; name: string; country: string; wallet: string; accounts: Account[]; status: "active" | "paused" | "removed"; online: boolean; signedIn: boolean; open: number; done: number; missed: number; lost: number; limitCents?: number; funds: { free: string; held: string } | null };
export type NewPartner = { name: string; country: string; wallet: string; accounts: Account[]; limitCents?: number };

export const api = {
  partners: () => call<{ partners: Partner[]; countries: { code: string; currency: string; methods: string[] }[] }>("GET", "/partners"),
  addPartner: (p: NewPartner, proof: string) => call<{ id: string; key: string }>("POST", "/partners", { ...p, checked: true, proof }),
  changePartner: (id: string, change: { status?: Partner["status"]; limitCents?: number | null }, proof: string) => call<{ ok: true }>("POST", `/partners/${id}/change`, { ...change, proof }),
  partnerKey: (id: string, proof: string) => call<{ key: string }>("POST", `/partners/${id}/key`, { proof }),
  disputes: () => call<Dispute[]>("GET", "/disputes").catch((e: unknown) => (e instanceof ApiError && e.status === 404 ? [] : Promise.reject(e))),
  heldOrders: () => call<HeldOrder[]>("GET", "/holds"),
  decideHeld: (id: string, toShopBps: number, why: string, proof: string) => call<{ ok: true }>("POST", `/holds/${id}/decide`, { toShopBps, why, proof }),
  decideDispute: (id: string, to: "shop" | "partner" | "confirm", why: string, proof: string) => call<{ ok: true }>("POST", `/disputes/${id}/decide`, { to, why, proof }),
  directory: (q: string) => call<{ results: DirectoryEntry[] }>("GET", `/directory?q=${encodeURIComponent(q)}`),
  suspendPerson: (id: string, suspend: boolean, reason: string | null, proof: string) => call<{ suspended: boolean }>("POST", `/people/${id}/suspend`, { suspend, ...(reason ? { reason } : {}), proof }),
  pauseBusiness: (id: string, paused: boolean, proof: string) => call<{ paused: boolean }>("POST", `/orgs/${id}/pause`, { paused, proof }),
  setLevel: (id: string, tier: Tier, limits: { perCheckoutCents?: number; monthlyCents?: number }, proof: string) => call<{ level: unknown }>("POST", `/reviews/${id}/level`, { tier, ...limits, proof }),
  reviews: () => call<{ on: boolean; reviews: BusinessReview[] }>("GET", "/reviews"),
  decideReview: (id: string, approve: boolean, note: string | null, proof: string) => call<{ review: unknown }>("POST", `/reviews/${id}/decide`, { approve, ...(note ? { note } : {}), proof }),
  me: () => call<Me>("GET", "/me"),
  signIn: async (email: string) => {
    const o = await call<Req>("POST", "/login/options", { email });
    return call<{ ok: true }>("POST", "/login/finish", { flow: o.flow, response: await touch(o) });
  },
  setupInfo: (token: string) => call<Reg & { email: string }>("POST", "/enroll/options", { token }),
  setup: async (o: Reg, name: string) => call<{ ok: true }>("POST", "/enroll/finish", { flow: o.flow, response: await create(o), name }),
  recover: (email: string, code: string, recoveryCode: string) => call<{ ok: true }>("POST", "/recover", { email, code, recoveryCode }),
  /** A fresh passkey touch; returns a single-use proof for one change. */
  stepUp: async () => {
    const o = await call<Req>("POST", "/step-up/options");
    return (await call<{ proof: string }>("POST", "/step-up/finish", { flow: o.flow, response: await touch(o) })).proof;
  },
  security: () => call<Security>("GET", "/security"),
  addPasskey: async (name: string, proof?: string) => {
    const o = await call<Reg>("POST", "/security/passkeys/options", proof ? { proof } : {});
    return call<{ ok: true; signInAgain: boolean }>("POST", "/security/passkeys/finish", { flow: o.flow, response: await create(o), name });
  },
  removePasskey: (id: string, proof: string) => call<{ ok: true }>("POST", `/security/passkeys/${encodeURIComponent(id)}/remove`, { proof }),
  setRecoveryEmail: (email: string | null, by: { proof: string } | { code: string }) => call<{ ok: true }>("POST", "/security/recovery-email", { email, ...by }),
  newRecoveryCodes: (proof: string) => call<{ codes: string[] }>("POST", "/security/recovery-codes", { proof }),
  logout: () => call<{ ok: true }>("POST", "/logout"),
  overview: () => call<Overview>("GET", "/overview"),
  /** The stop switch for all money going out: one owner pulls it, two lift it. */
  outflows: () => call<Outflows>("GET", "/outflows"),
  revenue: () => call<Revenue>("GET", "/revenue"),
  pauseOutflows: (reason: string, proof: string) => call<{ paused: true }>("POST", "/outflows/pause", { reason, proof }),
  resumeOutflows: (proof: string) => call<{ paused: boolean; message?: string }>("POST", "/outflows/resume", { proof }),
  options: () => call<{ publicUrl: string | null; settlement: { chain: string; chainName: string; symbol: string }[] }>("GET", "/options"),
  projects: () => call<Project[]>("GET", "/projects"),
  project: (id: string) => call<Detail>("GET", `/projects/${id}`),
  create: (p: NewProject, proof: string) => call<{ project: Project; apiKey: string; webhookSecret: string }>("POST", "/projects", { ...p, proof }),
  update: (id: string, p: { name?: string; webhookUrl?: string; allowedOrigins?: string[]; receiptInvite?: boolean }, proof: string) => call<Project>("POST", `/projects/${id}/update`, { ...p, proof }),
  settlement: (id: string, address: string, proof: string) => call<Project>("POST", `/projects/${id}/settlement`, { address, proof }),
  restrictedKey: (id: string, label: string, scopes: string[], proof: string) => call<{ key: string; key_id: string; scopes: string[] }>("POST", `/projects/${id}/restricted-keys`, { label, scopes, proof }),
  revokeRestrictedKey: (id: string, keyId: string, proof: string) => call<{ revoked: string }>("POST", `/projects/${id}/restricted-keys/${encodeURIComponent(keyId)}/revoke`, { proof }),
  referrals: (id: string) => call<{ code: string; shareBps: number; earnedCents: number; projects: { id: string; name: string; joined: string; settledCents: number; feeCents: number; earnedCents: number }[] }>("GET", `/projects/${id}/referrals`),
  rotateKey: (id: string, proof: string) => call<{ apiKey: string }>("POST", `/projects/${id}/rotate-key`, { proof }),
  rotateWebhookSecret: (id: string, proof: string) => call<{ webhookSecret: string }>("POST", `/projects/${id}/rotate-webhook-secret`, { proof }),
  approvalKey: (id: string, proof: string) => call<{ approvalKey: string }>("POST", `/projects/${id}/approval-key`, { proof }),
  pause: (id: string, paused: boolean, proof: string) => call<Project>("POST", `/projects/${id}/pause`, { paused, proof }),
  redeliver: (id: string, event: string) => call<{ ok: true }>("POST", `/projects/${id}/webhooks/${event}/redeliver`),
  approvePayout: (id: string, payout: string, approvalKey: string) => call<{ id: string; status: string }>("POST", `/projects/${id}/payouts/${payout}/approve`, { approvalKey }),
  cancelPayout: (id: string, payout: string, proof: string) => call<{ id: string; status: string }>("POST", `/projects/${id}/payouts/${payout}/cancel`, { proof }),
  activity: () => call<Activity[]>("GET", "/activity"),
  approvals: () => call<Approvals>("GET", "/approvals"),
  reports: () => call<CustomerReport[]>("GET", "/reports"),
  resolveReport: (session: string, report: string, note: string) => call<{ ok: true }>("POST", `/reports/${encodeURIComponent(session)}/${encodeURIComponent(report)}/resolve`, { note }),
  /** The passkey signs this payout's own challenge, which the signer checks itself. */
  approveHeld: async (a: HeldPayout, credentials: string[], rpId: string) => {
    const r = await touch({ flow: "", options: { challenge: a.challenge, rpId, allowCredentials: credentials.map((id) => ({ id, type: "public-key" })), userVerification: "required", timeout: 120_000 } });
    return call<{ ok: true }>("POST", `/approvals/${a.id}/approve`, { id: r.id, response: { authenticatorData: r.response.authenticatorData, clientDataJSON: r.response.clientDataJSON, signature: r.response.signature } });
  },
  declineHeld: (id: string, proof: string) => call<{ ok: true }>("POST", `/approvals/${id}/reject`, { proof }),
};
