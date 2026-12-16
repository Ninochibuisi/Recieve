/**
 * How every Recievr email looks: one quiet, centered column on white. The
 * mark at the top, a large heading, a short grey lead, then either a code in
 * wide monospace or a single black button, and a small footnote.
 *
 * The plain-text part is always sent too, so the HTML is only presentation.
 * Fonts are the system's own (San Francisco on Apple devices, Segoe UI on
 * Windows, Roboto on Android), so nothing is downloaded and nothing breaks.
 */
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
const MONO = `ui-monospace,SFMono-Regular,'SF Mono',Menlo,Consolas,'Liberation Mono',monospace`;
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
    ? `<tr><td align="center" style="padding:28px 0 8px"><div style="font-family:${MONO};font-size:40px;line-height:48px;font-weight:500;letter-spacing:14px;color:${INK};padding-left:14px">${esc(m.code)}</div></td></tr>`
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
