/** Customer reports: an automatic chain check that can speed things up but never credit, claim or reveal anything. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DepositTransfer } from "@recievr/core";
import { DEPOSIT_TRON, deposit, newCheckout, usdcArb, usdtTron, world } from "./helpers.js";

const TX = "a".repeat(64);
type Seen = DepositTransfer & { to: string };
const seen = (over: Partial<Seen> = {}): Seen => ({ ...deposit({ txHash: TX, depth: 30 }), to: DEPOSIT_TRON, ...over });

async function setup(txs: [string, Seen[]][] = [], extra: { lookupFails?: boolean } = {}) {
  const w = await world({ txs: new Map(txs), ...extra });
  const s = await newCheckout(w);
  await w.engine.quote(s.client_token, { chain: "tron", token: usdtTron.address, mode: "deposit" });
  return { w, s };
}

test("a payment the watcher missed is found from its transaction ID and goes through every normal check", async () => {
  const { w, s } = await setup([[`tron:${TX}`, [seen()]]]);
  const r = await w.engine.reportIssue(s.client_token, { category: "not_showing", txHash: TX });
  assert.equal(r.outcome, "found");
  assert.equal(r.escalated, false);
  assert.equal(r.title, "We found your payment");
  // the same evaluation as a watcher deposit: confirmed depth moves it to conversion
  assert.equal((await w.engine.checkout(s.client_token)).state, "converting");
  // asking again is answered from the last check, with no new lookup, and says we already have it
  const again = await w.engine.reportIssue(s.client_token, { category: "not_showing", txHash: TX.toUpperCase() });
  assert.equal(again.outcome, "complete");
  assert.equal(w.lookups.length, 1);
});

test("a report can't credit a failed transfer, a fake coin or another order's payment", async () => {
  const other = "b".repeat(64);
  const fake = "c".repeat(64);
  const failed = "d".repeat(64);
  const { w, s } = await setup([
    [`tron:${other}`, [seen({ txHash: other, to: "TJCnKsPa7y5okkXvQAidZBzqx3QyQ6sxMW" })]],
    [`tron:${fake}`, [seen({ txHash: fake, token: "TXLAQ63Xg1NAzckPwKHvzw7CSEmLMEqcdj" })]],
    [`tron:${failed}`, [seen({ txHash: failed, succeeded: false })]],
  ]);
  const a = await w.engine.reportIssue(s.client_token, { category: "not_showing", txHash: other });
  assert.equal(a.outcome, "not_to_this_order");
  assert.doesNotMatch(a.body, /TJCn/, "never echoes where it went");
  const b = await w.engine.reportIssue(s.client_token, { category: "not_showing", txHash: fake });
  assert.equal(b.outcome, "wrong_coin");
  assert.equal(b.escalated, true, "a person looks at coins sent in error");
  const c = await w.engine.reportIssue(s.client_token, { category: "not_showing", txHash: failed });
  assert.equal(c.outcome, "found", "handed to the normal checks, which then refuse it");
  await w.engine.tick();
  const sess = (await w.engine.session(s.id))!;
  assert.equal(sess.state, "awaiting_payment");
  assert.equal(w.signerCalls.length, 0, "no money moved");
  assert.ok(sess.notes.some((n) => n.includes("failed")));
});

test("sent on the wrong network, not visible yet, nodes down, or no ID: honest answers", async () => {
  // An EVM deposit address is the same string on every EVM network, so coins sent on the wrong one are spotted.
  const ADDR = "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc";
  const evmTx = "0x" + "e".repeat(64);
  const ev = await world({ allocate: () => ADDR, txs: new Map([[`base:${evmTx}`, [seen({ txHash: evmTx, to: ADDR.toLowerCase(), token: usdcArb.address })]]]) });
  const es = await newCheckout(ev);
  await ev.engine.quote(es.client_token, { chain: "arbitrum", token: usdcArb.address, mode: "deposit" });
  const wrong = await ev.engine.reportIssue(es.client_token, { category: "not_showing", txHash: evmTx.toUpperCase().replace("0X", "0x"), chain: "base" });
  assert.equal(wrong.outcome, "wrong_network");
  assert.equal(wrong.escalated, true);
  assert.match(wrong.body, /Base/);

  const { w, s } = await setup();
  assert.equal((await w.engine.reportIssue(s.client_token, { category: "not_showing", txHash: "f".repeat(64) })).outcome, "not_yet_visible");
  const status = await w.engine.reportIssue(s.client_token, { category: "not_showing" });
  assert.equal(status.outcome, "status");
  assert.equal(status.title, "We're still waiting for your payment");

  const down = await setup([], { lookupFails: true });
  assert.equal((await down.w.engine.reportIssue(down.s.client_token, { category: "not_showing", txHash: TX })).outcome, "not_yet_visible");
});

test("junk is refused before any lookup; repeated reports are capped; a person is asked at most three times", async () => {
  const { w, s } = await setup();
  for (const bad of ["0x" + "a".repeat(64), "zz", TX + "00", "a".repeat(63) + "<"]) await assert.rejects(w.engine.reportIssue(s.client_token, { category: "not_showing", txHash: bad }), /transaction ID/);
  await assert.rejects(w.engine.reportIssue(s.client_token, { category: "other", contact: "not an email" }), /email/);
  assert.equal(w.lookups.length, 0);
  await assert.rejects(w.engine.reportIssue("cs_" + "x".repeat(43), { category: "other" }), /not found/);

  let escalated = 0;
  for (let i = 0; i < 6; i++) {
    w.advance(11 * 60_000);
    const r = await w.engine.reportIssue(s.client_token, { category: "other", message: `try ${i}` });
    if (r.escalated) escalated++;
  }
  assert.equal(escalated, 3);
  // each escalation tells the merchant, without the customer's words
  await w.engine.tick();
  const hooks = w.sent.filter((x) => x.body.includes("checkout.session.issue_reported"));
  assert.equal(hooks.length, 3);
  for (const h of hooks) assert.doesNotMatch(h.body, /try \d/);
  // a burst is slowed down
  const b = await setup();
  for (let i = 0; i < 4; i++) await b.w.engine.reportIssue(b.s.client_token, { category: "not_showing" });
  await assert.rejects(b.w.engine.reportIssue(b.s.client_token, { category: "not_showing" }), /too many/);
});

test("customer words are cleaned; staff see open reports and close them", async () => {
  const { w, s } = await setup();
  const r = await w.engine.reportIssue(s.client_token, { category: "other", message: "  sent from ‮exchange\u0007 <b>x</b>  ", contact: "me@example.com" });
  assert.equal(r.escalated, true);
  const open = await w.engine.openReports();
  assert.equal(open.length, 1);
  assert.equal(open[0]!.report.message, "sent from exchange <b>x</b>", "control and direction characters removed; shown as text");
  assert.equal(open[0]!.report.contact, "me@example.com");
  assert.equal(open[0]!.merchantName, "Northwind Audio");
  await w.engine.resolveReport(s.id, r.id, "owner@example.com", "Payment arrived late; matched.");
  assert.equal((await w.engine.openReports()).length, 0);
  await assert.rejects(w.engine.resolveReport(s.id, "rpt_nope", "x", "y"), /not found/);
});

test("feedback: once, only after paying, rating 1 to 5", async () => {
  const { w, s } = await setup([[`tron:${TX}`, [seen()]]]);
  await assert.rejects(w.engine.leaveFeedback(s.client_token, { rating: 5 }), /once the payment is done/);
  await w.engine.reportIssue(s.client_token, { category: "not_showing", txHash: TX });
  await assert.rejects(w.engine.leaveFeedback(s.client_token, { rating: 9 }), /1 to 5/);
  await w.engine.leaveFeedback(s.client_token, { rating: 5, comment: "Quick and clear." });
  await w.engine.leaveFeedback(s.client_token, { rating: 1 });
  const f = (await w.engine.session(s.id))!.feedback!;
  assert.equal(f.rating, 5, "the first answer stands");
  assert.equal(f.comment, "Quick and clear.");
});
