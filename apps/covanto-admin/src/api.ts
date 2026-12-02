/** The dashboard's only way to the server: same origin, cookie session, its own header on every change. */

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
  webhookSecrets: number;
  settlement: { chain: string; chainName: string; symbol: string; address: string; usableFrom: string };
  freshAddresses: boolean;
  paused: boolean;
  createdAt: string | null;
  payments30d?: number;
  lastPaymentAt?: string | null;
};

export type SessionRow = { id: string; reference: string; amountCents: number; state: string; createdAt: string; paidWith: { chain: string; symbol: string; mode: string } | null; txHash: string | null };
export type PayoutRow = { id: string; status: string; chain: string; symbol: string; to: string; amountCents: number; reference: string; createdAt: string; txHash: string | null; failure: string | null };
export type Delivery = { id: string; type: string; created: number; status: "pending" | "delivered" | "dead"; attempts: number; lastError: string | null };
export type Detail = {
  project: Project;
  sessions: SessionRow[];
  balances: { chain: string; token: string; symbol: string; available: string; reserved: string }[];
  payouts: PayoutRow[];
  destinations: { id: string; chain: string; symbol: string; address: string; label?: string; usableFrom: string }[];
  approvalKeySet: boolean;
  deliveries: Delivery[];
};
export type Overview = {
  projects: number;
  paused: number;
  payments24h: number;
  settled7dCents: number;
  open: number;
  attention: { project: string; projectName: string; kind: string; id: string; note: string; at: string }[];
  daily: { day: string; cents: number }[];
};
export type Activity = { at: string; action: string; project?: string; detail?: string; ip: string };
export type NewProject = { name: string; domain: string; webhookUrl: string; allowedOrigins: string[]; chain: string; symbol: string; address: string; settlementXpub?: string };

let onSignedOut: () => void = () => {};
export const whenSignedOut = (fn: () => void) => (onSignedOut = fn);

async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/admin/api${path}`, {
      method,
      credentials: "same-origin",
      headers: method === "POST" ? { "content-type": "application/json", "x-covanto-admin": "1" } : {},
      body: body === undefined ? (method === "POST" ? "{}" : null) : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "NETWORK", "Can't reach the server. Check your connection.");
  }
  const data = (await res.json().catch(() => null)) as { error?: { code: string; message: string } } | null;
  if (!res.ok) {
    if (res.status === 401 && path !== "/login" && data?.error?.message === "Sign in again.") onSignedOut();
    throw new ApiError(res.status, data?.error?.code ?? "ERROR", data?.error?.message ?? "Something went wrong.");
  }
  return data as T;
}

export const api = {
  me: () => call<{ signedIn: boolean }>("GET", "/me"),
  login: (password: string, code: string) => call<{ ok: true }>("POST", "/login", { password, code }),
  logout: () => call<{ ok: true }>("POST", "/logout"),
  overview: () => call<Overview>("GET", "/overview"),
  options: () => call<{ publicUrl: string | null; settlement: { chain: string; chainName: string; symbol: string }[] }>("GET", "/options"),
  projects: () => call<Project[]>("GET", "/projects"),
  project: (id: string) => call<Detail>("GET", `/projects/${id}`),
  create: (p: NewProject, code: string) => call<{ project: Project; apiKey: string; webhookSecret: string }>("POST", "/projects", { ...p, code }),
  update: (id: string, p: { name?: string; webhookUrl?: string; allowedOrigins?: string[] }, code: string) => call<Project>("POST", `/projects/${id}/update`, { ...p, code }),
  settlement: (id: string, address: string, code: string) => call<Project>("POST", `/projects/${id}/settlement`, { address, code }),
  rotateKey: (id: string, code: string) => call<{ apiKey: string }>("POST", `/projects/${id}/rotate-key`, { code }),
  rotateWebhookSecret: (id: string, code: string) => call<{ webhookSecret: string }>("POST", `/projects/${id}/rotate-webhook-secret`, { code }),
  approvalKey: (id: string, code: string) => call<{ approvalKey: string }>("POST", `/projects/${id}/approval-key`, { code }),
  pause: (id: string, paused: boolean, code: string) => call<Project>("POST", `/projects/${id}/pause`, { paused, code }),
  redeliver: (id: string, event: string) => call<{ ok: true }>("POST", `/projects/${id}/webhooks/${event}/redeliver`),
  approvePayout: (id: string, payout: string, approvalKey: string) => call<{ id: string; status: string }>("POST", `/projects/${id}/payouts/${payout}/approve`, { approvalKey }),
  cancelPayout: (id: string, payout: string, code: string) => call<{ id: string; status: string }>("POST", `/projects/${id}/payouts/${payout}/cancel`, { code }),
  activity: () => call<Activity[]>("GET", "/activity"),
};
