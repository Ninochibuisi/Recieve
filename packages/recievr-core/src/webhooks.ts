/**
 * Delivering events to merchants.
 *
 * A webhook URL is chosen by the merchant, so Recievr's servers will fetch
 * whatever it points at. Without guards that is a server-side request
 * forgery hole: a URL aimed at a cloud metadata address or an internal
 * service. The URL is checked when it is saved, and every resolved IP is
 * checked again at send time (DNS can change after the check). Redirects are
 * never followed.
 */

export type WebhookUrlCheck = { ok: true; url: URL } | { ok: false; reason: string };

const BLOCKED_HOST = /(^|\.)(localhost|local|internal|intranet|lan|home|corp|localdomain|home\.arpa)$/i;

export function checkWebhookUrl(input: string, testMode = false): WebhookUrlCheck {
  let u: URL;
  try {
    u = new URL(input);
  } catch {
    return { ok: false, reason: "not a valid URL" };
  }
  if (u.protocol !== "https:") return { ok: false, reason: "must use https" };
  if (u.username || u.password) return { ok: false, reason: "must not contain credentials" };
  if (u.port && u.port !== "443" && !testMode) return { ok: false, reason: "must use the standard https port" };
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isIpLiteral(host)) return { ok: false, reason: "must use a host name, not an IP address" };
  if (BLOCKED_HOST.test(host) || !host.includes(".")) return { ok: false, reason: "must be a public host name" };
  return { ok: true, url: u };
}

function isIpLiteral(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":") || /^0x[0-9a-f]+$/i.test(host) || /^\d+$/.test(host);
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

const V4_BLOCKED: [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved and broadcast
];

function v4Public(ip: string): boolean {
  const n = ipv4ToInt(ip);
  if (n === null) return false;
  for (const [base, bits] of V4_BLOCKED) {
    const b = ipv4ToInt(base) as number;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    if (((n & mask) >>> 0) === ((b & mask) >>> 0)) return false;
  }
  return true;
}

/**
 * True only for a public unicast address. Run against every address the
 * host resolves to, then connect to that exact address (pin it), so a DNS
 * change between check and connect can't redirect the request.
 */
export function isPublicIp(ip: string): boolean {
  const s = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (!s.includes(":")) return v4Public(s);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (mapped) return v4Public(mapped[1] as string);
  if (s === "::" || s === "::1") return false;
  const first = parseInt(s.split(":")[0] || "0", 16);
  if ((first & 0xfe00) === 0xfc00) return false; // fc00::/7 unique local, incl. fd00:ec2::254 metadata
  if ((first & 0xffc0) === 0xfe80) return false; // link-local
  if ((first & 0xff00) === 0xff00) return false; // multicast
  if (s.startsWith("64:ff9b:") || s.startsWith("2001:db8:") || s.startsWith("100::")) return false;
  return (first & 0xe000) === 0x2000; // global unicast 2000::/3 only
}

/** Every resolved address must be public; one private answer fails the delivery. */
export function allPublic(ips: readonly string[]): boolean {
  return ips.length > 0 && ips.every(isPublicIp);
}

/* ---------- retries ---------- */

/** Minutes after the first failure, then each retry. Roughly three days in all. */
export const WEBHOOK_RETRY_MINUTES: readonly number[] = Object.freeze([1, 5, 15, 60, 180, 360, 720, 720, 1440, 1440]);

/**
 * When to try again after `failedAttempts` failures, or null to give up.
 * Up to 20% random spread so retries from many merchants don't arrive
 * together.
 */
export function nextWebhookAttempt(failedAttempts: number, lastAttempt: Date, random: number): Date | null {
  if (!Number.isInteger(failedAttempts) || failedAttempts < 1) throw new RangeError("failedAttempts must be at least 1");
  const minutes = WEBHOOK_RETRY_MINUTES[failedAttempts - 1];
  if (minutes === undefined) return null;
  const jitter = 1 + Math.min(Math.max(random, 0), 1) * 0.2;
  return new Date(lastAttempt.getTime() + Math.round(minutes * 60_000 * jitter));
}

/** A 2xx response counts as delivered. Redirects count as failures: they are never followed. */
export function isDelivered(status: number): boolean {
  return status >= 200 && status < 300;
}

export type WebhookEventType =
  | "checkout.session.completed"
  | "checkout.session.expired"
  | "checkout.session.payment_detected"
  | "checkout.session.underpaid"
  | "checkout.session.held"
  | "checkout.session.refund_due"
  | "checkout.session.issue_reported"
  /** A card payment the buyer's bank is taking back, or a protected one the buyer says is wrong. */
  | "checkout.session.disputed"
  /** Paid and waiting in the protected-payments contract: send the order now. `completed` follows when it's yours. */
  | "checkout.session.protected"
  /** A refund the business sent: from its own wallet, checked on the network, or in its card account. */
  | "checkout.session.refunded"
  | "payout.settled"
  | "payout.sent"
  | "payout.failed"
  | "balance.credited"
  | "project.payout_address_changed"
  | "project.payout_destination_added"
  | "project.api_key_created"
  | "project.api_key_revoked"
  /** A billing plan emailed its customer a new invoice. */
  | "billing.invoice_sent"
  | "billing.invoice_paid"
  /** The invoice's due date passed unpaid. It can still be paid for 30 days after. */
  | "billing.invoice_overdue"
  /** Sent only when someone presses Send test event in the dashboard. Carries no payment. */
  | "webhook.test";

export type WebhookEvent = {
  id: string;
  type: WebhookEventType;
  created: number;
  livemode: boolean;
  data: Record<string, unknown>;
};
