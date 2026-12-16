import { test } from "node:test";
import assert from "node:assert/strict";
import { LOGO_CID, logoAttachment, mailFromText, mailHtml, mailText, receiptHtml, receiptSubject, receiptText } from "../src/email.js";
import { senderName } from "../src/receipt-mail.js";

test("an email shows the mark, heading, code and footnote, and escapes what it's given", () => {
  const html = mailHtml({ heading: "Your sign-up code", body: ["Enter it to **finish**. <b>no</b>"], code: "652071", footnote: "Ignore this if it wasn't you." });
  assert.ok(html.includes(`src="cid:${LOGO_CID}"`));
  assert.ok(html.includes("Your sign-up code"));
  assert.ok(html.includes(">652071<"));
  assert.ok(html.includes("&lt;b&gt;no&lt;/b&gt;"));
  assert.ok(!html.includes("<b>no</b>"));
  assert.ok(html.includes("font-weight:500\">finish</span>"));
  assert.ok(!html.includes("—"), "no em dashes");
  assert.ok(logoAttachment().content.length > 1000);
});

test("a subject and text become heading, body, button and footnote", () => {
  const m = mailFromText("Recievr: a payout could not be sent", "First line.\nSecond line.\n\nCancel it now: https://example.test/x#1\n\nIf this wasn't you, sign in.");
  assert.equal(m.heading, "A payout could not be sent");
  assert.deepEqual(m.body, ["First line.\nSecond line.", "Cancel it now."]);
  assert.deepEqual(m.action, { label: "Open link", url: "https://example.test/x#1" });
  assert.equal(m.footnote, "If this wasn't you, sign in.");
  assert.ok(mailText(m).includes("Open link: https://example.test/x#1"));
  assert.ok(mailHtml(m).includes('href="https://example.test/x#1"'));
});

const receipt = (over: Record<string, unknown> = {}) =>
  ({
    to: "buyer@example.test",
    merchantName: "Northwind Audio",
    merchantDomain: "northwind.example",
    reference: "Order 1042",
    receiptId: "MXQ8F2K4ZP71AB",
    amountCents: 12900,
    paidAt: new Date("2026-12-16T19:41:00Z"),
    paidWith: { amount: "129", symbol: "USDC", chainName: "Arbitrum" },
    txHash: "0x7d2c5a1e9b3f40c8a61e2d7f9c0b5a3e8d4f1c6b2a9e0d3f7c5b1a8e4d2f6c9b",
    invite: "https://recievr.com/?ref=NWAUDIO",
    testMode: false,
    ...over,
  }) as Parameters<typeof receiptHtml>[0];

test("a receipt shows the shop, amount and rows, and never the customer's address", () => {
  const html = receiptHtml(receipt());
  assert.equal(receiptSubject(receipt()), "Your receipt from Northwind Audio: $129.00");
  for (const s of ["Receipt from <span", ">$129.00<", "Paid 16 December 2026, 19:41 UTC", "Northwind Audio (northwind.example)", "MXQ8F2K4ZP71AB", "129 USDC on Arbitrum", "0x7d2c5a1e...4d2f6c9b", "Selling online?", "https://recievr.com/?ref=NWAUDIO"]) {
    assert.ok(html.includes(s), s);
  }
  assert.ok(html.includes("$129.00 paid to Northwind Audio. Order 1042.</div>"), "preview line doesn't repeat Order");
  assert.ok(!html.includes("buyer@example.test") && !receiptText(receipt()).includes("buyer@example.test"));
  assert.ok(!html.includes("—") && !receiptText(receipt()).includes("—"), "no em dashes");
});

test("a receipt prefixes a bare reference, escapes shop text, and leaves out the invite when not allowed", () => {
  const html = receiptHtml(receipt({ reference: "1042", merchantName: "<b>Shop</b>", invite: undefined, testMode: true }));
  assert.ok(html.includes("Order 1042.</div>"));
  assert.ok(html.includes("&lt;b&gt;Shop&lt;/b&gt;") && !html.includes("<b>Shop</b>"));
  assert.ok(!html.includes("Selling online?"));
  assert.ok(html.includes("Test payment. No real money moved."));
  assert.ok(receiptSubject(receipt({ testMode: true })).startsWith("[Test] "));
});

test("a receipt's sender name can't break the From header", () => {
  assert.equal(senderName('Evil"\r\nBcc: x@y <z>'), "Evil Bcc: x@y z via Recievr");
  assert.equal(senderName("   "), "Your payment via Recievr");
  assert.equal(senderName("A".repeat(80)).length, 60 + " via Recievr".length);
});
