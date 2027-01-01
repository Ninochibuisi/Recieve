/**
 * How every Recievr email looks: one quiet, centered column on white. The
 * mark at the top, a large heading, a short grey lead, then either a code in
 * large spaced digits or a single black button, and a small footnote.
 *
 * The plain-text part is always sent too, so the HTML is only presentation.
 * Fonts are the system's own (San Francisco on Apple devices, Segoe UI on
 * Windows, Roboto on Android), so nothing is downloaded and nothing breaks.
 */
import type { ReceiptMail } from "@recievr/engine";
import { MAIL_LOGO_PNG } from "./mail-logo.js";

export interface Mail {
  /** Large heading, a few words. */
  heading: string;
  /** Short paragraphs under the heading. Wrap words in **double stars** to darken them. */
  body: string[];
  /** A one-time code, shown large and spaced. */
  code?: string;
  /** One button. */
  action?: { label: string; url: string };
  /** Small print at the bottom, such as what to do if this wasn't you. */
  footnote?: string;
}

export const LOGO_CID = "mark@recievr";
export const logoAttachment = () => ({ filename: "recievr.png", content: Buffer.from(MAIL_LOGO_PNG, "base64"), contentType: "image/png", cid: LOGO_CID, contentDisposition: "inline" as const });

const SANS = `-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Helvetica,Arial,sans-serif`;
const INK = "#111111";
const MUTED = "#8a8a8f";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
/** Escapes, then turns **x** into dark text and line breaks into <br>. */
const rich = (s: string) =>
  esc(s)
    .replace(/\*\*(.+?)\*\*/g, `<span style="color:${INK};font-weight:500">$1</span>`)
    .replace(/\n/g, "<br>");
const plain = (s: string) => s.replace(/\*\*(.+?)\*\*/g, "$1");

/**
 * Builds a Mail from an older subject-and-text message: the subject becomes
 * the heading, a closing "If this wasn't you" paragraph the footnote, and a
 * link at the end of a paragraph its button.
 */
export function mailFromText(subject: string, text: string): Mail {
  const heading = subject.replace(/^Recievr:\s*/, "").replace(/^./, (c) => c.toUpperCase());
  const paras = text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  let footnote: string | undefined;
  if (paras.length > 1 && /^If (this|you)\b/.test(paras[paras.length - 1]!)) footnote = paras.pop();
  let action: Mail["action"];
  const body = paras.map((p) => {
    const m = !action && p.match(/^([\s\S]*?)\s*(https:\/\/\S+)$/);
    if (!m) return p;
    action = { label: "Open link", url: m[2]! };
    return m[1]!.replace(/:\s*$/, ".");
  }).filter(Boolean);
  return { heading, body, ...(action ? { action } : {}), ...(footnote ? { footnote } : {}) };
}

export function mailText(m: Mail): string {
  const parts = [m.heading, ...m.body.map(plain)];
  if (m.code) parts.push(m.code);
  if (m.action) parts.push(`${m.action.label}: ${m.action.url}`);
  if (m.footnote) parts.push(plain(m.footnote));
  return parts.join("\n\n");
}

export function mailHtml(m: Mail, subject = m.heading): string {
  const p = (s: string, extra = "") => `<p style="margin:0 0 16px;font-family:${SANS};font-size:16px;line-height:28px;letter-spacing:0.2px;color:${MUTED};${extra}">${rich(s)}</p>`;
  const code = m.code
    ? `<tr><td align="center" style="padding:28px 0 8px"><div style="font-family:${SANS};font-size:42px;line-height:52px;font-weight:600;letter-spacing:12px;font-variant-numeric:tabular-nums;color:${INK};padding-left:12px">${esc(m.code)}</div></td></tr>`
    : "";
  const action = m.action
    ? `<tr><td align="center" style="padding:24px 0 8px"><a href="${esc(m.action.url)}" style="display:inline-block;background:${INK};color:#ffffff;font-family:${SANS};font-size:15px;font-weight:500;line-height:20px;text-decoration:none;padding:14px 28px;border-radius:12px">${esc(m.action.label)}</a></td></tr>`
    : "";
  const foot = m.footnote
    ? `<tr><td align="center" style="padding:36px 0 0">${p(m.footnote, "font-size:14px;line-height:24px;margin:0")}</td></tr>`
    : "";
  const preview = esc(plain(m.body[0] ?? m.heading)).slice(0, 140);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${esc(subject)}</title>
</head>
<body style="margin:0;padding:0;background:#ffffff;-webkit-text-size-adjust:100%">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${preview}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#ffffff">
<tr><td align="center" style="padding:56px 24px 48px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:440px">
<tr><td align="center" style="padding:0 0 40px">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td style="padding:10px;border:1px solid #e6e6e8;border-radius:22px;background:#ffffff">
<img src="cid:${LOGO_CID}" width="56" height="56" alt="Recievr" style="display:block;border:0;outline:none;width:56px;height:56px;border-radius:14px">
</td></tr></table>
</td></tr>
<tr><td align="center" style="padding:0 0 20px"><h1 style="margin:0;font-family:${SANS};font-size:32px;line-height:40px;font-weight:600;letter-spacing:-0.6px;color:${INK}">${esc(m.heading)}</h1></td></tr>
<tr><td align="center">${m.body.map((s) => p(s)).join("")}</td></tr>
${code}${action}${foot}
</table>
</td></tr>
</table>
</body>
</html>`;
}

/* ---------- receipts ---------- */

const LINE = "#ececee";
const usd = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const when = (d: Date) =>
  `${d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })}, ${d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "UTC" })} UTC`;
const shortHash = (h: string) => (h.length > 20 ? `${h.slice(0, 10)}...${h.slice(-8)}` : h);

/** The rows of a receipt, in order, for both the HTML and the plain-text part. */
function receiptRows(r: ReceiptMail): [string, string][] {
  return [
    ["Paid to", r.merchantDomain ? `${r.merchantName} (${r.merchantDomain})` : r.merchantName],
    ["Order", r.reference],
    ["Receipt", r.receiptId],
    ["Date", when(r.paidAt)],
    ...(r.paidWith ? ([["Paid with", `${r.paidWith.amount} ${r.paidWith.symbol} on ${r.paidWith.chainName}`]] as [string, string][]) : []),
    ...(r.byCard ? ([["Paid with", "Card"]] as [string, string][]) : []),
    ...(r.txHash ? ([["Transaction", r.txHash]] as [string, string][]) : []),
  ];
}

/** The inbox preview line. A shop reference that already says "Order" isn't prefixed again. */
const preheader = (r: ReceiptMail) =>
  `${usd(r.amountCents)} paid to ${r.merchantName}. ${/^order\b/i.test(r.reference.trim()) ? r.reference.trim() : `Order ${r.reference}`}.`.slice(0, 140);

export function receiptSubject(r: ReceiptMail): string {
  return `${r.testMode ? "[Test] " : ""}Your receipt from ${r.merchantName}: ${usd(r.amountCents)}`;
}

/** Why the customer got this, and the promise they agreed to. */
const why = (r: ReceiptMail) =>
  `You asked for this receipt when you paid ${r.merchantName}. Recievr used your email only to send it and has now deleted it: no marketing, no newsletters. For anything about your order, contact ${r.merchantName} at ${r.merchantDomain}.`;

export function receiptText(r: ReceiptMail): string {
  const rows = receiptRows(r).map(([k, v]) => `${k}: ${v}`);
  return [
    `Receipt from ${r.merchantName}`,
    `${usd(r.amountCents)} paid`,
    ...(r.testMode ? ["This was a test payment. No real money moved."] : []),
    rows.join("\n"),
    why(r),
    ...(r.invite ? [`Selling online? Take crypto payments on your own site the way ${r.merchantName} does: customers pay with any coin, you receive dollars in your own wallet. 1% a payment, no monthly fee. ${r.invite}`] : []),
  ].join("\n\n");
}

/**
 * A receipt: who was paid and how much, large; then the details in labelled
 * rows; then why the customer got it; then, when the shop allows it, a quiet
 * card inviting them to take crypto payments too.
 */
export function receiptHtml(r: ReceiptMail): string {
  const subject = receiptSubject(r);
  const small = (_s = "", extra = "") => `font-family:${SANS};font-size:14px;line-height:22px;color:${MUTED};${extra}`;
  const rows = receiptRows(r)
    .map(([k, v], i) => {
      const value = k === "Transaction" ? `<span style="font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px" title="${esc(v)}">${esc(shortHash(v))}</span>` : esc(v);
      return `<tr><td style="${small("", `padding:14px 0;${i ? `border-top:1px solid ${LINE};` : ""}white-space:nowrap;vertical-align:top`)}">${esc(k)}</td><td align="right" style="font-family:${SANS};font-size:15px;line-height:22px;color:${INK};padding:14px 0 14px 24px;${i ? `border-top:1px solid ${LINE};` : ""}word-break:break-word">${value}</td></tr>`;
    })
    .join("");
  const test = r.testMode
    ? `<tr><td align="center" style="padding:0 0 28px"><span style="display:inline-block;${small("", "font-size:13px;line-height:18px;color:#8a5a00;background:#fff4dc;border-radius:999px;padding:6px 14px")}">Test payment. No real money moved.</span></td></tr>`
    : "";
  const invite = r.invite
    ? `<tr><td style="padding:40px 0 0">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f6f6f7;border-radius:18px"><tr><td style="padding:24px 24px 26px">
<p style="margin:0 0 6px;font-family:${SANS};font-size:16px;line-height:24px;font-weight:600;color:${INK}">Selling online?</p>
<p style="margin:0 0 18px;${small("", "font-size:15px;line-height:24px")}">Take crypto payments on your own site the way ${esc(r.merchantName)} does. Customers pay with any coin, you receive dollars in your own wallet. 1% a payment, no monthly fee.</p>
<a href="${esc(r.invite)}" style="display:inline-block;background:${INK};color:#ffffff;font-family:${SANS};font-size:14px;font-weight:500;line-height:20px;text-decoration:none;padding:11px 20px;border-radius:10px">Start for free</a>
</td></tr></table>
</td></tr>`
    : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${esc(subject)}</title>
</head>
<body style="margin:0;padding:0;background:#ffffff;-webkit-text-size-adjust:100%">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(preheader(r))}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#ffffff">
<tr><td align="center" style="padding:48px 24px 48px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:460px">
<tr><td align="center" style="padding:0 0 32px">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td style="padding:8px;border:1px solid #e6e6e8;border-radius:18px;background:#ffffff">
<img src="cid:${LOGO_CID}" width="44" height="44" alt="Recievr" style="display:block;border:0;outline:none;width:44px;height:44px;border-radius:11px">
</td></tr></table>
</td></tr>
<tr><td align="center" style="padding:0 0 6px"><p style="margin:0;${small("", "font-size:15px")}">Receipt from <span style="color:${INK};font-weight:500">${esc(r.merchantName)}</span></p></td></tr>
<tr><td align="center" style="padding:0 0 6px"><p style="margin:0;font-family:${SANS};font-size:44px;line-height:52px;font-weight:600;letter-spacing:-1px;font-variant-numeric:tabular-nums;color:${INK}">${esc(usd(r.amountCents))}</p></td></tr>
<tr><td align="center" style="padding:0 0 28px"><p style="margin:0;${small()}">Paid ${esc(when(r.paidAt))}</p></td></tr>
${test}
<tr><td style="border-top:1px solid ${LINE};border-bottom:1px solid ${LINE}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rows}</table>
</td></tr>
<tr><td style="padding:28px 0 0"><p style="margin:0;${small("", "font-size:13px;line-height:21px")}">${esc(why(r))}</p></td></tr>
${invite}
<tr><td align="center" style="padding:40px 0 0"><p style="margin:0;${small("", "font-size:12px;line-height:18px")}">Payment processed by Recievr</p></td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}
