/** Owner alerts reach a phone through ntfy or Telegram, as well as by email. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { pushAlerts, pushRequest } from "../src/alerts.js";
import { NO_ALERTS, type Notifier } from "../src/owner.js";

test("an ntfy topic gets a high-priority push with the subject as its title", () => {
  const r = pushRequest("https://ntfy.sh/recievr-owner-7f3k", "New sign-in to your Recievr dashboard", "Someone signed in.");
  assert.equal(r.url, "https://ntfy.sh/recievr-owner-7f3k");
  const h = r.init.headers as Record<string, string>;
  assert.equal(h.title, "New sign-in to your Recievr dashboard");
  assert.equal(h.priority, "high");
  assert.equal(r.init.body, "Someone signed in.");
  assert.equal(pushRequest("ntfy+https://push.example.test/owner", "a", "b").url, "https://push.example.test/owner");
});

test("a Telegram bot gets chat_id and text in the body, with nothing left in the address", () => {
  const r = pushRequest("https://api.telegram.org/bot123:ABC/sendMessage?chat_id=-1001", "Paused", "Money going out is paused.");
  assert.equal(r.url, "https://api.telegram.org/bot123:ABC/sendMessage");
  assert.deepEqual(JSON.parse(String(r.init.body)), { chat_id: "-1001", text: "Paused\n\nMoney going out is paused.", disable_web_page_preview: true });
});

test("any other address gets a chat webhook message", () => {
  const r = pushRequest("https://hooks.example.test/abc", "Subject", "Body");
  assert.deepEqual(JSON.parse(String(r.init.body)), { text: "Subject\n\nBody" });
});

test("addresses that can't work are refused at start-up", () => {
  assert.throws(() => pushAlerts(NO_ALERTS, "http://ntfy.sh/x"), /https/);
  assert.throws(() => pushAlerts(NO_ALERTS, "https://ntfy.sh/"), /topic/);
  assert.throws(() => pushAlerts(NO_ALERTS, "https://api.telegram.org/bot1:A/sendMessage"), /chat_id/);
  assert.throws(() => pushAlerts(NO_ALERTS, "not an address"), /web address/);
});

test("each alert is emailed and pushed once; a failed push is logged without its address and doesn't stop the email", async () => {
  const mailed: string[] = [];
  const mail: Notifier = { send: async (_to, subject) => void mailed.push(subject) };
  const pushed: string[] = [];
  const logs: string[] = [];
  const ok = pushAlerts(mail, "https://ntfy.sh/secret-topic", (async (url: string) => (pushed.push(url), new Response("", { status: 200 }))) as typeof fetch, (m) => logs.push(m));
  await ok.send(["owner@example.test"], "A payout is waiting", "Approve it.");
  assert.deepEqual(mailed, ["A payout is waiting"]);
  assert.deepEqual(pushed, ["https://ntfy.sh/secret-topic"]);

  const down = pushAlerts(mail, "https://ntfy.sh/secret-topic", (async () => {
    throw new TypeError("fetch failed: https://ntfy.sh/secret-topic");
  }) as typeof fetch, (m) => logs.push(m));
  await down.send(["owner@example.test"], "Second", "x");
  assert.deepEqual(mailed, ["A payout is waiting", "Second"]);
  assert.equal(logs.length, 1);
  assert.ok(!logs[0]!.includes("secret-topic"), logs[0]);
});

test("without a push address the email notifier is used as it is", () => {
  assert.equal(pushAlerts(NO_ALERTS, null), NO_ALERTS);
});
