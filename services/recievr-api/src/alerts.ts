/**
 * Security alerts to the owners by email: every sign-in, passkey change,
 * recovery and recovery-address change. Optional; without SMTP settings the
 * events are still in the encrypted activity log. With RECIEVR_ALERT_PUSH_URL
 * every owner alert also goes to the owner's phone (pushAlerts).
 */
import nodemailer from "nodemailer";
import { NO_ALERTS, type Notifier } from "./owner.js";
import { logoAttachment, mailFromText, mailHtml } from "./email.js";

export function smtpNotifier(url: string, from: string, log: (msg: string) => void = console.error): Notifier {
  const transport = nodemailer.createTransport(url);
  return {
    async send(to, subject, text, mail) {
      try {
        const html = mailHtml(mail ?? mailFromText(subject, text), subject);
        await transport.sendMail({ from, to, subject, text, html, attachments: [logoAttachment()] });
      } catch (err) {
        log(`[recievr] couldn't send a security alert: ${(err as Error).message}`);
      }
    },
  };
}

/**
 * The request that pushes one alert to `raw`. The address picks the format:
 *
 *  - https://ntfy.sh/<topic>, or ntfy+https://<your server>/<topic>: a
 *    high-priority push through the ntfy app.
 *  - https://api.telegram.org/bot<token>/sendMessage?chat_id=<id>: a message
 *    from your Telegram bot.
 *  - any other https address: a chat webhook taking {"text": ...}.
 *
 * Throws on an address it can't use, so a bad setting is caught at start-up.
 */
export function pushRequest(raw: string, subject: string, text: string): { url: string; init: RequestInit } {
  const ntfy = raw.startsWith("ntfy+");
  let u: URL;
  try {
    u = new URL(ntfy ? raw.slice(5) : raw);
  } catch {
    throw new Error("RECIEVR_ALERT_PUSH_URL isn't a web address");
  }
  if (u.protocol !== "https:") throw new Error("RECIEVR_ALERT_PUSH_URL must be https");
  // Header values must be one line of plain characters.
  const title = subject.replace(/[^\x20-\x7e]/g, " ").slice(0, 120);
  if (ntfy || u.hostname === "ntfy.sh") {
    if (!u.pathname.replace(/\//g, "")) throw new Error("RECIEVR_ALERT_PUSH_URL: the ntfy address needs a topic");
    return { url: u.toString(), init: { method: "POST", headers: { "content-type": "text/plain; charset=utf-8", title, priority: "high", tags: "rotating_light" }, body: text } };
  }
  if (u.hostname === "api.telegram.org") {
    const chat = u.searchParams.get("chat_id");
    if (!chat || !u.pathname.endsWith("/sendMessage")) throw new Error("RECIEVR_ALERT_PUSH_URL: the Telegram address must be .../bot<token>/sendMessage?chat_id=<id>");
    u.search = "";
    return { url: u.toString(), init: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: chat, text: `${subject}\n\n${text}`, disable_web_page_preview: true }) } };
  }
  return { url: u.toString(), init: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: `${subject}\n\n${text}` }) } };
}

/**
 * Sends every owner alert through `mail` and also pushes it once to the
 * owner's phone. A push that fails is logged without the address, which
 * holds a secret (a topic or a bot token), and never blocks the email.
 */
export function pushAlerts(mail: Notifier, url: string | null, fetchImpl: typeof fetch = fetch, log: (msg: string) => void = console.error): Notifier {
  if (!url) return mail;
  pushRequest(url, "check", "check");
  return {
    async send(to, subject, text, m) {
      const { url: target, init } = pushRequest(url, subject, text);
      const push = fetchImpl(target, { ...init, redirect: "error", signal: AbortSignal.timeout(10_000) })
        .then((res) => {
          if (!res.ok) log(`[recievr] couldn't push an alert: the service answered ${res.status}`);
        })
        .catch((err: Error) => log(`[recievr] couldn't push an alert: ${err.name}`));
      await Promise.all([mail === NO_ALERTS ? undefined : mail.send(to, subject, text, m), push]);
    },
  };
}
