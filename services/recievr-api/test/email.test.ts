import { test } from "node:test";
import assert from "node:assert/strict";
import { LOGO_CID, logoAttachment, mailFromText, mailHtml, mailText } from "../src/email.js";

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
