/**
 * Sends customers' receipts by SMTP. The sender shows the shop's name
 * ("Shop via Recievr") from Recievr's own address; nothing else is set from
 * what a shop or customer typed.
 */
import nodemailer from "nodemailer";
import type { ReceiptMail, ReceiptPort } from "@recievr/engine";
import { logoAttachment, receiptHtml, receiptSubject, receiptText } from "./email.js";

/** A shop name safe for a From header: one line, no angle brackets or quotes, at most 60 characters. */
export const senderName = (merchant: string) => `${merchant.replace(/[\r\n<>"\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60) || "Your payment"} via Recievr`;

export function smtpReceipts(url: string, from: string, log: (msg: string) => void = console.error): ReceiptPort {
  const transport = nodemailer.createTransport(url);
  return {
    async send(r: ReceiptMail) {
      try {
        await transport.sendMail({
          from: { name: senderName(r.merchantName), address: from },
          to: r.to,
          subject: receiptSubject(r),
          text: receiptText(r),
          html: receiptHtml(r),
          attachments: [logoAttachment()],
        });
        return true;
      } catch (err) {
        // Never log the address: the reason is enough.
        log(`[recievr] couldn't send a receipt: ${(err as Error).message.replace(/[^\s@<>]+@[^\s@<>]+/g, "<address>")}`);
        return false;
      }
    },
  };
}
