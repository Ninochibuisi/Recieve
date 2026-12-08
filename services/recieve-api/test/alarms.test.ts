/**
 * Owner alerts (platform plan 5.5): each worth waking someone for, each kind
 * at most once an hour, and plain about what to check.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { SignerPending } from "@recieve/core";
import { unusualPayout } from "@recieve/engine";
import { Alarms, observeSigner } from "../src/alarms.js";
import { SHIELD, Shield } from "../src/shield.js";

function setup() {
  const sent: { subject: string; text: string }[] = [];
  const c = { t: 1_800_000_000_000 };
  return { sent, c, alarms: new Alarms((subject, text) => void sent.push({ subject, text }), () => c.t) };
}

test("each kind of alert goes out at most once an hour", () => {
  const { sent, c, alarms } = setup();
  assert.ok(alarms.raise("x", "a", "b"));
  assert.ok(!alarms.raise("x", "a", "b"));
  assert.ok(alarms.raise("y", "a", "b"), "other kinds aren't held up");
  c.t += 60 * 60_000;
  assert.ok(alarms.raise("x", "a", "b"));
  assert.equal(sent.length, 3);
});

test("the signer refusing is alerted; being paused or waiting for approval is not; callers see the same results and errors", async () => {
  const { sent, alarms } = setup();
  const signer = observeSigner(
    {
      forward: async (p: { n: number }) => {
        if (p.n === 1) throw new SignerPending("paused", "paused");
        if (p.n === 2) throw new SignerPending("waiting for a passkey", "approval", "ap_1");
        if (p.n === 3) throw new Error("refused: the destination is not on the allowlist");
        return { txHash: "0xabc" };
      },
      name: "signer",
    },
    alarms,
  );
  assert.deepEqual(await signer.forward({ n: 0 }), { txHash: "0xabc" });
  assert.equal(signer.name, "signer");
  await assert.rejects(signer.forward({ n: 1 }), SignerPending);
  await assert.rejects(signer.forward({ n: 2 }), SignerPending);
  assert.equal(sent.length, 0);
  await assert.rejects(signer.forward({ n: 3 }), /allowlist/);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.subject, /signer refused or failed/);
  assert.match(sent[0]!.text, /"forward".*allowlist/s);
});

test("every new payout address is alerted, once each; ordinary events are not", () => {
  const { sent, alarms } = setup();
  alarms.event("m_1", "project.payout_destination_added", { chain: "arbitrum", address: "0xA", usable_from: "2026-12-10T00:00:00Z" });
  alarms.event("m_1", "project.payout_destination_added", { chain: "arbitrum", address: "0xB" });
  alarms.event("m_1", "project.payout_address_changed", { chain: "arbitrum", new_address: "0xC" });
  alarms.event("m_1", "project.payout_destination_added", { chain: "arbitrum", address: "0xA" });
  alarms.event("m_1", "checkout.session.completed", {});
  assert.equal(sent.length, 3);
  assert.ok(sent.every((s) => /new payout address/.test(s.subject)));
  assert.match(sent[0]!.text, /0xA.*pause the project's payouts/s);
});

test("a payout far above what the project usually sends is alerted", () => {
  assert.equal(unusualPayout(90_000, []), null, "a first payout under $1,000");
  assert.deepEqual(unusualPayout(100_000, []), { usualCents: null });
  assert.equal(unusualPayout(60_000, [25_000, 10_000]), null, "under three times the largest");
  assert.deepEqual(unusualPayout(80_000, [25_000, 10_000]), { usualCents: 25_000 });
  assert.equal(unusualPayout(40_000, [1_000]), null, "under $500 is never unusual");
  const { sent, alarms } = setup();
  alarms.unusualPayout({ merchantId: "m_1", payoutId: "po_1", cents: 80_000, usualCents: 25_000, chain: "arbitrum", to: "0xA" });
  assert.match(sent[0]!.text, /\$800\.00.*\$250\.00/s);
});

test("a chain not read for 10 minutes, or far behind, is alerted", () => {
  const { sent, c, alarms } = setup();
  alarms.watched("arbitrum", true);
  c.t += 5 * 60_000;
  alarms.watched("arbitrum", false);
  assert.equal(sent.length, 0);
  c.t += 6 * 60_000;
  alarms.watched("arbitrum", false);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text, /11 minutes/);
  c.t += 2 * 60 * 60_000;
  alarms.watched("arbitrum", true);
  c.t += 60_000;
  alarms.watched("arbitrum", false);
  assert.equal(sent.length, 1, "a good read starts the count again");
  alarms.behind("base", 400, 450);
  alarms.behind("base", 500, 450);
  assert.equal(sent.length, 2);
});

test("a surge of failed sign-ins on the merchant dashboard is alerted once", () => {
  const { sent, alarms } = setup();
  const s = new Shield(Date.now, randomBytes(32), SHIELD, { surge: (n) => alarms.signInSurge("merchant dashboard", n) });
  for (let i = 0; i < SHIELD.surgePerMinute * 2; i++) s.failed(`10.0.${i >> 8}.${i & 255}`);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.subject, /surge of failed sign-ins on the merchant dashboard/);
});
