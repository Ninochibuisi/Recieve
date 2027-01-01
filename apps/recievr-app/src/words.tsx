/** The words, colours and small rules every page shares. */
import { ApiError, cancelled, type Role } from "./api";

export const errText = (e: unknown, fallback: string) => (cancelled(e) ? null : e instanceof ApiError ? e.message : fallback);

export const ROLE_WORDS: Record<Role, string> = {
  owner: "Owner",
  admin: "Admin",
  developer: "Developer",
  finance: "Finance",
  viewer: "Viewer",
  cashier: "Cashier",
};
export const ROLE_HELP: Record<Role, string> = {
  owner: "Everything, including other owners",
  admin: "Everything except changing owners",
  developer: "Projects and keys",
  finance: "Payouts, and approving other people's",
  viewer: "Can look, but not at buyers' details",
  cashier: "Takes payments at the till. Can't see buyers' details",
};
export const may = (role: Role, what: "projects" | "keys" | "members" | "addresses") =>
  what === "members" || what === "addresses" ? role === "owner" || role === "admin" : role === "owner" || role === "admin" || role === "developer";

export const PAID = ["paid", "converting", "forwarding", "settled"];
export const WAITING = ["open", "awaiting_payment", "confirming"];
export const DAY = 86_400_000;

export const PAYMENT_STATE: Record<string, { label: string; tone: string }> = {
  open: { label: "Waiting", tone: "idle" },
  awaiting_payment: { label: "Waiting", tone: "idle" },
  confirming: { label: "Confirming", tone: "wait" },
  paid: { label: "Paid", tone: "ok" },
  converting: { label: "Paid, converting", tone: "ok" },
  forwarding: { label: "Paid, sending to you", tone: "ok" },
  settled: { label: "Paid", tone: "ok" },
  protected_send: { label: "Paid, protected. Send it", tone: "wait" },
  protected_sent: { label: "Paid, protected", tone: "wait" },
  disputed: { label: "Disputed", tone: "warn" },
  underpaid: { label: "Paid too little", tone: "warn" },
  expired: { label: "Expired", tone: "idle" },
  held: { label: "Held for review", tone: "warn" },
  refunded: { label: "Refunded", tone: "idle" },
  failed: { label: "Needs a person", tone: "bad" },
};
export const PAYOUT_STATE: Record<string, { label: string; tone: string }> = {
  pending_approval: { label: "Waiting for approval", tone: "wait" },
  queued: { label: "Queued", tone: "wait" },
  sent: { label: "Sent", tone: "wait" },
  confirmed: { label: "Arrived", tone: "ok" },
  failed: { label: "Failed", tone: "bad" },
  cancelled: { label: "Cancelled", tone: "idle" },
};
export const usd = (cents: number) => (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
/** A token amount from base units, without floating point: 1234500 with 6 decimals is 1.2345. */
export function tokens(v: string, decimals: number | null): string {
  if (decimals === null || !/^\d+$/.test(v)) return v;
  const s = v.padStart(decimals + 1, "0");
  const whole = s.slice(0, s.length - decimals).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = s.slice(s.length - decimals).replace(/0+$/, "");
  return frac ? `${whole}.${frac.slice(0, 6)}` : whole;
}
export function StateTag({ map, state }: { map: Record<string, { label: string; tone: string }>; state: string }) {
  const s = map[state] ?? { label: state.replace(/_/g, " "), tone: "idle" };
  return <span className={`badge tone-${s.tone}`}>{s.label}</span>;
}
