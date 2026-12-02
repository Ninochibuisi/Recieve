/**
 * Security alerts to the owners by email: every sign-in, passkey change,
 * recovery and recovery-address change. Optional; without SMTP settings the
 * events are still in the encrypted activity log.
 */
import nodemailer from "nodemailer";
import type { Notifier } from "./owner.js";

export function smtpNotifier(url: string, from: string, log: (msg: string) => void = console.error): Notifier {
  const transport = nodemailer.createTransport(url);
  return {
    async send(to, subject, text) {
      try {
        await transport.sendMail({ from, to, subject, text });
      } catch (err) {
        log(`[covanto] couldn't send a security alert: ${(err as Error).message}`);
      }
    },
  };
}
