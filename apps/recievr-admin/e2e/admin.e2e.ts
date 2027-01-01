/**
 * The owner dashboard in a real browser, against the real admin server
 * (in-process Postgres, fake chain), signing in with Chrome's virtual
 * passkey device. Run: pnpm --filter @recievr/admin e2e
 */
import { usability, usable } from "../../../brand/test/usable.mjs";
import assert from "node:assert/strict";
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { AesGcmSealer, MemoryControlStore, MemoryRevenueStore, Outflows, RevenueService, type SqlClient } from "@recievr/engine";
import { chromium, type CDPSession, type Page } from "playwright";
import { buildAdminServer } from "../../../services/recievr-api/src/admin-server.ts";
import { addOwner, OwnerAuth, OwnerStore, totp, unbase32 } from "../../../services/recievr-api/src/owner.ts";
import { Accounts, AccountStore } from "../../../services/recievr-api/src/accounts.ts";
import { pgliteClient } from "../../../services/recievr-api/src/runtime.ts";
import { LocalPartners } from "../../../packages/recievr-local/src/index.ts";
import { street } from "../../../packages/recievr-hold/test/street.ts";
import { town } from "../../../packages/recievr-local/test/town.ts";
import { harness } from "../../../services/recievr-api/test/harness.ts";

const PORT = 5391;
const ORIGIN = `http://localhost:${PORT}`;
const SHOTS = process.env.SHOTS ?? "";
const ADDR = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
const ME = "owner@example.com";

function pglite(db: PGlite): SqlClient {
  const wrap = (q: Pick<PGlite, "query">): SqlClient => ({
    query: (text, params) => q.query(text, params ?? []) as never,
    transaction: (fn) => db.transaction((tx) => fn(wrap(tx as unknown as PGlite))),
  });
  return wrap(db);
}

const h = await harness();
const owner = new OwnerStore(pglite(new PGlite()), new AesGcmSealer([["k1", Buffer.alloc(32, 3)]]));
await owner.migrate();
const creds = await addOwner(owner, ME);
const code = () => totp(unbase32(creds.totpSecret), Math.floor(Date.now() / 30_000));
const sent: string[] = [];
const auth = new OwnerAuth(owner, { origin: ORIGIN, rpID: "localhost", rpName: "Recievr" }, { send: async (_to, subject) => void sent.push(subject) });
// Stands in for the payout signer: holds one payout and checks the passkey answer with the key the dashboard publishes.
const held = { id: "apr_0123456789abcdef01", reason: "first payout to this address", summary: { amount: "1,500.00", coin: "USDC", network: "Base", to: ADDR }, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString(), challenge: randomBytes(32).toString("base64url") };
const signerState = { approvers: [] as { credentialId: string; publicKey: string; origin: string; rpId: string }[], decided: [] as string[] };
const sha = (b: Buffer) => createHash("sha256").update(b).digest();
const signer = {
  approvals: async () => ({ approvals: signerState.decided.length ? [] : [held], credentials: signerState.approvers.map((a) => a.credentialId), rpId: "localhost" }),
  decide: async (id: string, action: "approve" | "reject", a?: { credentialId: string; authenticatorData: string; clientDataJSON: string; signature: string }) => {
    if (id !== held.id || signerState.decided.length) throw new Error("no such approval");
    if (action === "approve") {
      const who = signerState.approvers.find((x) => x.credentialId === a?.credentialId);
      if (!who || !a) throw new Error("not an approver");
      const c = JSON.parse(Buffer.from(a.clientDataJSON, "base64url").toString()) as { challenge: string; origin: string };
      if (c.challenge !== held.challenge || c.origin !== who.origin) throw new Error("wrong request or site");
      const ad = Buffer.from(a.authenticatorData, "base64url");
      if (!ad.subarray(0, 32).equals(sha(Buffer.from(who.rpId))) || (ad[32]! & 0x05) !== 0x05) throw new Error("not verified");
      const key = createPublicKey({ key: Buffer.from(who.publicKey, "base64"), format: "der", type: "spki" });
      if (!verify(key.asymmetricKeyType === "ed25519" ? null : "sha256", Buffer.concat([ad, sha(Buffer.from(a.clientDataJSON, "base64url"))]), key, Buffer.from(a.signature, "base64url"))) throw new Error("bad signature");
    }
    signerState.decided.push(`${action}:${id}`);
  },
};
const outflows = new Outflows(new MemoryControlStore(), { now: () => new Date(), alert: (subject) => void sent.push(subject) });
const revenueStore = new MemoryRevenueStore();
await revenueStore.putEarning({ sessionId: "sess_fee_1", merchantId: "m", chain: "arbitrum", token: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", symbol: "USDC", decimals: 6, amount: 645_000n, held: "wallet", from: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65", at: new Date() });
await revenueStore.putEarning({ sessionId: "sess_fee_2", merchantId: "m", chain: "arbitrum", token: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", symbol: "USDC", decimals: 6, amount: 1_250_000n, held: "treasury", at: new Date() });
const revenue = new RevenueService(h.store, revenueStore, { convert: async () => ({ txHash: "0x" }), forward: async () => ({ txHash: "0x" }) } as never, { treasuries: {}, hotWallets: {}, minimumDollars: 100, maxSignerAttempts: 1, now: () => new Date(), id: () => "x", lookup: async () => [] });
// Live merchant accounts, with one business waiting for a decision.
const accountStore = new AccountStore(pgliteClient(new PGlite()), new AesGcmSealer([["k1", Buffer.alloc(32, 5)]]), "e2e-accounts-".repeat(4));
await accountStore.migrate();
const merchantMail: string[] = []; // approval emails are checked in the account tests; this business has no members
const accounts = new Accounts(accountStore, { origin: "https://live.example.com", rpID: "live.example.com", rpName: "Recievr" }, { send: async (_to, subject) => void merchantMail.push(subject) }, Date.now, undefined, "live");
await accountStore.putOrg({
  id: "org_northwind01",
  name: "Northwind Audio",
  mode: "live",
  review: { status: "submitted", business: { legalName: "Northwind Audio Ltd", country: "GB", website: "https://northwind.example", sells: "Headphones and speakers, shipped in the UK", monthlyVolume: "10k-100k", applicantRole: "Founder" }, submittedAt: new Date().toISOString(), submittedBy: "acct_1", decidedAt: null, decidedBy: null, note: null },
  projects: [],
  createdAt: new Date().toISOString(),
});
// Local payments waiting for a person, on a real contract: an unclear name, a stranger's account, and nothing seen.
const local = await town();
for (const i of [1, 2, 3]) await local.addPartner(i, { rate: 5_490_000 + i * 1000, name: ["Lucia Prado", "Bruno Reis", "Rafael Nunes"][i - 1]! });
const unclear = await local.start({ buyer: local.buyer("Maria da Silva Souza") });
await local.desk.arrived("p1", local.notice(unclear, { sender: "M SOUZA", text: `PIX ${unclear.payTo!.code} <b>paid</b>` }));
const silent = await local.start({ buyer: local.buyer("Pedro Alves Costa"), units: 42_500_000n });
await local.desk.iPaid(silent.id, silent.who.id);
await local.wait(40 * 60);
await local.desk.tick();
// A protected order its buyer says is wrong, old enough to decide.
const st = await street({ at: Math.floor(Date.now() / 1000) });
const wrong = await st.paid(st.sale({ shop: "Northwind Audio", reference: "Order 2001" }));
await st.desk.sent("mer_1", wrong.sessionId, "DHL 4471 9920");
await st.look();
await st.press(wrong, "dispute");
await st.look();
await st.desk.say(wrong.sessionId, "buyer", "One of the two was missing <b>!</b>");
await st.desk.say(wrong.sessionId, "shop", "The box weighed what two weigh.");
st.wait(25 * 3_600);
await st.desk.tick();
const admin = buildAdminServer({ hold: st.desk, local: local.desk, partners: new LocalPartners({ store: local.store, countries: { BR: local.here }, funds: local.fundsOf, pepper: "p".repeat(40), now: local.now }), accounts, revenue, outflows, signer, approverSite: { origin: ORIGIN, rpId: "localhost" }, engine: h.engine, payouts: h.payouts, auth, owner, publicUrl: "https://pay.example.com", dist: new URL("../dist", import.meta.url).pathname, alertsOn: true });
await admin.listen({ port: PORT, host: "127.0.0.1" });

// some history: one existing project with checkouts
const shop = await h.engine.registerMerchant({ name: "Northwind Audio", domain: "northwind.example", webhookUrl: "https://northwind.example/hooks", allowedOrigins: ["https://northwind.example"], settlement: { chain: "base", symbol: "USDC", address: ADDR } });
for (const [i, amt] of [12_900, 4_500, 89_000].entries()) await h.engine.createSession(shop.apiKey, { amount_cents: amt, reference: `Order ${1040 + i}` }, `seed-order-${i}`);

const problems: string[] = [];
const browser = await chromium.launch();
const shot = async (page: Page, name: string) => {
  await usable(page, name);
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.waitForTimeout(450); // let entrance animations finish
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
};
let passed = 0;
const step = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok   ${name}`);
};

/** Chrome's virtual passkey device: Face ID / fingerprint that always says yes (unless told not to). */
async function passkeyDevice(page: Page) {
  const cdp: CDPSession = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  return {
    verified: (yes: boolean) => cdp.send("WebAuthn.setUserVerified", { authenticatorId, isUserVerified: yes }),
    /** The device is lost: every passkey on it is gone. */
    wipe: () => cdp.send("WebAuthn.clearCredentials", { authenticatorId }),
    count: async () => (await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials.length,
  };
}

try {
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, deviceScaleFactor: SHOTS ? 2 : 1 });
  const page = await ctx.newPage();
  (globalThis as { __page?: Page }).__page = page;
  // 401/403s from the deliberately refused attempts below are expected; anything else is a problem
  page.on("console", (m) => m.type() === "error" && !/status of 40[13]/.test(m.text()) && problems.push(`console: ${m.text()}`));
  page.on("pageerror", (e) => problems.push(`page: ${e.message}`));
  page.on("dialog", (d) => (problems.push(`dialog: ${d.message()}`), d.dismiss()));
  const device = await passkeyDevice(page);
  const confirm = async (button: string) => {
    await page.getByRole("dialog").getByRole("button", { name: button }).click();
  };

  await step("the setup link from the server registers a passkey, and only once", async () => {
    await page.goto(`${ORIGIN}/admin/#/setup/${creds.enrollToken}`);
    await page.getByText(ME).waitFor();
    await shot(page, "1-setup");
    await page.getByRole("button", { name: "Create passkey" }).click();
    await page.getByRole("heading", { name: "Overview" }).waitFor();
    assert.equal(await device.count(), 1);
    assert.ok(!page.url().includes(creds.enrollToken), "the spent link isn't left in the address bar");
    await shot(page, "2-overview");
  });

  await step("sign-in is an email and a passkey; strangers and unverified touches are refused", async () => {
    await page.getByRole("button", { name: "Sign out" }).first().click();
    await page.getByRole("heading", { name: "Sign in" }).waitFor();
    await page.getByLabel("Email").fill("someone@else.example");
    await page.getByRole("button", { name: "Continue with passkey" }).click();
    await page.getByRole("alert").waitFor();
    await page.getByLabel("Email").fill(ME);
    await device.verified(false);
    await page.getByRole("button", { name: "Continue with passkey" }).click();
    await page.getByRole("alert").filter({ hasText: /passkey/ }).waitFor();
    await device.verified(true);
    await shot(page, "3-sign-in");
    await page.getByRole("button", { name: "Continue with passkey" }).click();
    await page.getByRole("heading", { name: "Overview" }).waitFor();
    assert.ok(sent.some((s) => /New sign-in/.test(s)), "a sign-in alert went out");
  });

  await step("add a project: details, address check, passkey, secrets shown once", async () => {
    await page.getByRole("button", { name: "Add project" }).first().click();
    await page.getByRole("button", { name: "Continue" }).click();
    assert.ok(await page.getByText("Give it a name you'll recognise.").isVisible(), "validation shows");
    await page.getByLabel("Name").fill("Senfive");
    await page.getByLabel("Domain").fill("senfive.com");
    await page.getByLabel("Webhook address").fill("https://senfive.com/api/recievr");
    await page.getByLabel("Sites allowed to show the checkout").fill("https://senfive.com");
    await page.getByLabel(/Your wallet address/).fill(ADDR);
    await shot(page, "4-add-project");
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("heading", { name: "Check before adding" }).waitFor();
    const add = page.getByRole("button", { name: "Add project" }).last();
    assert.ok(await add.isDisabled(), "can't add before confirming the address");
    await page.getByText("This is my wallet, and I checked the address.").click();
    await add.click();
    await page.getByRole("dialog").getByText(/Confirm with your passkey/).waitFor();
    await shot(page, "5-confirm");
    await confirm("Add project");
    await page.getByRole("heading", { name: "Project added" }).waitFor();
    const key = await page.locator(".secret-value").first().innerText();
    assert.match(key, /^rcsk_test_/);
    await shot(page, "6-secrets");
    assert.ok(await page.getByRole("button", { name: "Done" }).isDisabled(), "must confirm saving first");
    await page.getByText(/I've saved these/).click();
    await page.getByRole("button", { name: "Done" }).click();
    await page.getByRole("heading", { name: /Senfive/ }).waitFor();
    assert.ok((await h.session(key)).id, "the key works");
    assert.ok(!(await page.content()).includes(key), "secret not on the page afterwards");
  });

  await step("projects list and a project's payments", async () => {
    await page.getByRole("link", { name: "Projects", exact: true }).first().click();
    await page.getByText("Northwind Audio").waitFor();
    await shot(page, "7-projects");
    await page.getByText("Northwind Audio").click();
    await page.getByText("Order 1042").waitFor();
    await shot(page, "8-payments");
  });

  await step("replace a key and pause, each behind a fresh passkey touch", async () => {
    await page.getByRole("link", { name: "Settings" }).click();
    await page.getByRole("heading", { name: "Keys", exact: true }).waitFor();
    await shot(page, "9-settings");
    await page.getByRole("button", { name: "Replace" }).first().click();
    await device.verified(false);
    await confirm("Replace key");
    await page.getByRole("dialog").getByRole("alert").waitFor();
    await device.verified(true);
    await confirm("Replace key");
    await page.getByRole("heading", { name: "New API key" }).waitFor();
    await page.getByText(/I've saved this/).click();
    await page.getByRole("button", { name: "Done" }).click();
    await page.getByRole("button", { name: "Pause project" }).click();
    await confirm("Pause");
    await page.getByText(/Open payments still finish/).waitFor();
    const r = await h.app.inject({ method: "POST", url: "/v1/sessions", headers: { authorization: `Bearer ${shop.apiKey}`, "idempotency-key": "paused-check-1" }, payload: { amount_cents: 500, reference: "x" } });
    assert.equal(r.statusCode, 401);
  });

  await step("security: recovery address needs a passkey touch or a code", async () => {
    await page.getByRole("link", { name: "Security" }).first().click();
    await page.getByRole("heading", { name: "Passkeys" }).waitFor();
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByRole("dialog").getByLabel("Email").fill("backup@example.com");
    await page.getByRole("dialog").getByLabel("Code from your authenticator app").fill(code() === "000000" ? "111111" : "000000");
    await page.getByRole("button", { name: "Save with code" }).click();
    await page.getByRole("dialog").getByRole("alert").waitFor();
    await page.getByRole("button", { name: "Confirm with passkey" }).click();
    await page.getByText("backup@example.com").waitFor();
    await shot(page, "10-security");
  });

  await step("approvals: a held payout is approved with the passkey, checked by the signer", async () => {
    await page.getByRole("link", { name: "Approvals" }).first().click();
    await page.getByText(/None of your passkeys can approve payouts yet/).waitFor();
    const sec = await page.evaluate(async () => (await (await fetch("/admin/api/security")).json()) as { passkeys: { approver: { credentialId: string; publicKey: string; origin: string; rpId: string } | null }[] });
    signerState.approvers.push(...sec.passkeys.flatMap((p) => (p.approver ? [p.approver] : [])));
    assert.ok(signerState.approvers.length >= 1);
    await page.reload();
    await page.getByText("Why it's held: first payout to this address").waitFor();
    await shot(page, "10b-approvals");
    await page.getByRole("button", { name: "Approve with passkey" }).click();
    await page.getByText("Nothing waiting").waitFor();
    assert.deepEqual(signerState.decided, [`approve:${held.id}`]);
  });

  await step("businesses: a business's details, approved with a passkey touch; limits only when an owner sets them", async () => {
    await page.getByRole("link", { name: "Businesses" }).first().click();
    await page.getByRole("heading", { name: "Northwind Audio Ltd" }).waitFor();
    await page.getByText("United Kingdom").waitFor();
    await shot(page, "10c-businesses");
    await page.getByRole("button", { name: "Approve", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Approve" }).click();
    await page.getByText("Nobody waiting").waitFor();
    await page.getByRole("cell", { name: /Northwind Audio Ltd/ }).waitFor();
    assert.equal((await accountStore.org("org_northwind01"))?.review?.status, "approved");
    // approval adds no limits; an owner who wants a closer look sets a level with a passkey touch
    await page.getByText("No limits of its own (server launch limits only)").waitFor();
    assert.equal((await accountStore.org("org_northwind01"))?.level, undefined, "approving adds no limits");
    await page.getByRole("button", { name: "Set limits" }).click();
    await page.getByLabel("Level").selectOption("enhanced");
    await page.getByLabel("One payment, dollars").fill("20,000");
    await page.getByLabel("30 days, dollars").fill("200,000");
    await page.getByRole("button", { name: "Save level" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Set level" }).click();
    await page.getByText("$20,000 a payment, $200,000 over 30 days").waitFor();
    await shot(page, "10d-business-level");
    assert.equal((await accountStore.org("org_northwind01"))?.level?.tier, "enhanced");
    // find a person and pause them
    await accountStore.insert({ id: "acct_pia00000001", email: "pia@northwind.example", userHandle: "h", passkeys: [], recoveryCodes: [], recoveryContact: null, recovery: null, networks: [], createdAt: new Date().toISOString() });
    await accountStore.putMember({ orgId: "org_northwind01", accountId: "acct_pia00000001", role: "developer", addedAt: new Date().toISOString(), addedBy: null });
    await page.getByLabel("Business name, email or id").fill("pia@");
    await page.getByRole("button", { name: "Search" }).click();
    await page.getByText("pia@northwind.example").waitFor();
    await page.getByRole("button", { name: "Pause", exact: true }).click();
    await page.getByLabel("Why pause pia@northwind.example").fill("Asked us to lock the account");
    await page.getByRole("button", { name: "Pause", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Pause" }).click();
    await page.getByRole("button", { name: "Unpause" }).waitFor();
    await shot(page, "10e-find-person");
    assert.ok((await accountStore.byId("acct_pia00000001"))?.suspended);
  });

  await step("customer reports: what the check found, their words as plain text, closed with a note", async () => {
    const cafe = await h.engine.registerMerchant({ name: "Harbor Cafe", domain: "harbor.example", webhookUrl: "https://harbor.example/hooks", allowedOrigins: ["https://harbor.example"], settlement: { chain: "base", symbol: "USDC", address: ADDR } });
    const s = await h.engine.createSession(cafe.apiKey, { amount_cents: 2_500, reference: "Order 1077" }, "report-order-1");
    await h.engine.reportIssue(s.client_token, { category: "other", message: "Sent from my exchange an hour ago. <b>urgent</b>", contact: "buyer@example.com" });
    await page.getByRole("link", { name: "Overview" }).first().click();
    await page.getByText("1 customer report needs a person").click();
    await page.getByRole("heading", { name: "Customer reports" }).waitFor();
    await page.getByText("Sent from my exchange an hour ago. <b>urgent</b>").waitFor();
    assert.equal(await page.locator(".quote b").count(), 0, "never rendered as markup");
    await shot(page, "10c-reports");
    await page.getByRole("button", { name: "Close with a note" }).click();
    await page.getByRole("dialog").getByLabel("What happened").fill("Arrived late from the exchange; matched to the order.");
    await page.getByRole("button", { name: "Close report" }).click();
    await page.getByText("Nothing to look at").waitFor();
  });

  await step("disputes: agreed beside arrived, a decision by passkey, and the exact call the group wallet approves", async () => {
    await page.getByRole("link", { name: "Overview" }).first().click();
    await page.getByText("2 local payments need a decision").click();
    await page.getByRole("heading", { name: "Disputes" }).waitFor();
    const first = page.getByRole("region", { name: /doesn't clearly match/ });
    await first.getByText("M SOUZA").waitFor();
    await first.getByText("Name unclear").waitFor();
    assert.equal(await first.locator(".side b").count(), 0, "bank messages are never markup");
    await shot(page, "10f-disputes");
    const second = page.getByRole("region", { name: /hasn't confirmed/ });
    await second.getByRole("button", { name: "Decide" }).click();
    const box = page.getByRole("dialog");
    assert.equal(await box.getByText("Ask the partner to confirm").count(), 0, "not offered when nothing arrived");
    assert.ok(await box.getByRole("button", { name: "Continue" }).isDisabled());
    await box.getByText("The customer paid. Pay the shop").click();
    await box.getByLabel("Why").fill("The customer's bank letter shows it arrived");
    await shot(page, "10g-decide");
    await box.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Confirm" }).click();
    await second.getByText(/Nothing has moved yet/).waitFor();
    await shot(page, "10h-decided");
    await first.getByRole("button", { name: "Decide" }).click();
    await box.getByText("It's fine. Ask the partner to confirm").click();
    await box.getByLabel("Why").fill("Checked with her bank: same person");
    await box.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Confirm" }).click();
    await first.waitFor({ state: "detached" });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "nothing runs off the side");
  });

  await step("a protected order that's wrong: both sides' words, a split by passkey, and the call for the group wallet", async () => {
    const one = page.getByRole("region", { name: /The buyer says something is wrong/ });
    await one.getByText("One of the two was missing <b>!</b>").waitFor();
    await one.getByText("The box weighed what two weigh.").waitFor();
    await one.getByRole("button", { name: "Decide" }).click();
    const box = page.getByRole("dialog");
    await box.getByText("Half each").click();
    await box.getByText("$50.00 to the shop, $50.00 back to the buyer").waitFor();
    await box.getByLabel("Why").fill("The weight fits one and a half boxes");
    await shot(page, "10i-held-decide");
    await box.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Confirm" }).click();
    await one.getByText(/Decided: \$50\.00 to the shop.*Nothing has moved yet/).waitFor();
    await shot(page, "10j-held-decided");
  });

  await step("overview: how many businesses and people, sign-ups per day, and the checks, each linking to where it's handled", async () => {
    await page.getByRole("link", { name: "Overview" }).first().click();
    const people = page.getByRole("region", { name: "Businesses and people" });
    await people.waitFor();
    const n = await accountStore.orgs();
    assert.equal(await people.locator(".stat").filter({ hasText: /^Businesses/ }).locator(".stat-value").innerText().then((t) => Number(t.split(" ")[0])), n.length, "the business count matches the records");
    await people.getByRole("heading", { name: "Sign-ups per day" }).waitFor();
    assert.equal(await people.locator(".bar-col").count(), 14, "two weeks of sign-ups");
    const checks = page.getByRole("region", { name: "Checks" });
    const reviews = checks.getByRole("link", { name: /Business reviews waiting/ });
    assert.equal(Number(await reviews.locator(".num").innerText()), n.filter((o) => o.review?.status === "submitted").length, "reviews waiting match the records");
    assert.equal(await checks.getByRole("link", { name: /Payments held for review/ }).locator(".num").innerText(), "0");
    await shot(page, "10d-overview-people");
    await reviews.click();
    await page.getByRole("heading", { name: "Businesses" }).first().waitFor();
  });

  await step("stop switch: one owner stops all money going out; starting again takes both", async () => {
    await page.getByRole("link", { name: "Overview" }).first().click();
    await page.getByRole("heading", { name: "Money going out" }).waitFor();
    await page.getByRole("heading", { name: "Fees earned" }).waitFor();
    await page.getByRole("cell", { name: "1.25", exact: true }).waitFor();
    await page.getByRole("cell", { name: "0.65", exact: true }).waitFor();
    await page.getByRole("button", { name: "Stop all money going out" }).click();
    await page.getByRole("dialog").getByLabel("Why").fill("drill: a key may have leaked");
    await confirm("Continue");
    await confirm("Stop it");
    await page.getByRole("strong").filter({ hasText: "All money going out is stopped." }).waitFor();
    assert.equal(await outflows.paused(), true);
    assert.ok(sent.some((s) => /paused all money going out/.test(s)), "owners were told");
    await shot(page, "9b-stopped");
    await page.getByRole("button", { name: "Start it again" }).click();
    await confirm("Confirm");
    await page.getByText(/asked to start it again/).waitFor();
    assert.equal(await outflows.paused(), true, "one owner can't lift it alone");
    await outflows.voteResume("second-owner@example.com");
    await page.reload();
    await page.getByRole("button", { name: "Stop all money going out" }).waitFor();
    assert.equal(await outflows.paused(), false);
  });

  await step("activity log records everything, with who did it", async () => {
    await page.getByRole("link", { name: "Activity" }).first().click();
    for (const a of ["Signed in", "First passkey added", "Project added", "API key replaced", "Project paused", "Money going out paused", "Recovery address changed", "Payout approved", "Customer report closed"]) await page.getByText(a, { exact: true }).first().waitFor();
    await shot(page, "11-activity");
  });

  await step("works at phone width, light and dark", async () => {
    for (const scheme of ["light", "dark"] as const) {
      const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: SHOTS ? 3 : 1, colorScheme: scheme, storageState: await ctx.storageState() });
      const p = await phone.newPage();
      p.on("pageerror", (e) => problems.push(`page: ${e.message}`));
      await p.goto(`${ORIGIN}/admin/#/`);
      await p.getByRole("heading", { name: "Overview" }).waitFor();
      const overflow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 0, `no sideways scroll (${overflow}px)`);
      await shot(p, `12-phone-${scheme}`);
      if (scheme === "dark") {
        await p.goto(`${ORIGIN}/admin/#/projects/${shop.merchant.id}`);
        await p.getByText("Order 1042").waitFor();
        await shot(p, "13-phone-dark-project");
      }
      await phone.close();
    }
  });

  await step("partners: add one, see the key once, limit, pause and resume them, each with a passkey", async () => {
    await page.getByRole("link", { name: "Partners" }).first().click();
    await page.getByRole("heading", { name: "Partners" }).waitFor();
    await page.getByRole("button", { name: "Add partner" }).click();
    for (const [l, v] of [["Full name", "Carla Mendes Rocha"], ["Bank", "Banco Dois"], ["Account number or ID", "carla@example.com"], ["Name on the account", "Carla Mendes Rocha"], ["Their wallet", "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65"]] as const) await page.getByLabel(l, { exact: true }).fill(v);
    assert.ok(await page.getByRole("button", { name: "Continue" }).isDisabled(), "not before their ID is checked");
    await page.getByLabel("I've checked their ID").check();
    await shot(page, "15-partner-add");
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("button", { name: "Add partner" }).last().click();
    await page.getByText(/^rclp_/).waitFor();
    await shot(page, "16-partner-key");
    await page.getByText(/I've saved this/).click();
    await page.getByRole("button", { name: "Done" }).click();
    const card = page.getByRole("region", { name: "Carla Mendes Rocha" });
    await card.getByRole("button", { name: "Limit" }).click();
    await page.getByLabel("Dollars").fill("250");
    await page.getByRole("button", { name: "Save" }).click();
    await page.getByRole("button", { name: "Save" }).click();
    await card.getByText("$250.00 an order").waitFor();
    await card.getByRole("button", { name: "Pause" }).click();
    await page.getByRole("button", { name: "Pause" }).last().click();
    await card.getByText("Paused").waitFor();
    await card.getByRole("button", { name: "Resume" }).click();
    await page.getByRole("button", { name: "Resume" }).last().click();
    await card.getByText("Offline").waitFor();
    await shot(page, "17-partners");
    await page.setViewportSize({ width: 390, height: 844 });
    await shot(page, "18-partners-phone");
    const w = await page.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(w <= 390, `${w}px wide on a phone`);
    await page.setViewportSize({ width: 1360, height: 900 });
  });

  await step("lost device: recovery codes let a new passkey in, then nothing else until signing in with it", async () => {
    await page.getByRole("button", { name: "Sign out" }).first().click();
    await device.wipe();
    await page.getByRole("link", { name: "Recover access" }).click();
    await page.getByRole("heading", { name: "Recover access" }).waitFor();
    await page.getByLabel("Email").fill(ME);
    await page.getByLabel("Code from your authenticator app").fill(code());
    await page.getByLabel("Recovery code").fill(creds.recoveryCodes[0] as string);
    await shot(page, "14-recover");
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("heading", { name: "Add a new passkey" }).waitFor();
    await page.getByRole("button", { name: "Create passkey" }).click();
    await page.getByRole("heading", { name: "Sign in" }).waitFor();
    await page.getByLabel("Email").fill(ME);
    assert.equal(await device.count(), 1, "the new passkey is on the device");
    await page.getByRole("button", { name: "Continue with passkey" }).click();
    await page.getByRole("heading", { name: "Overview" }).waitFor();
    assert.ok(sent.some((s) => /Recovery was used/.test(s)));
  });

  await step("sign out ends the session", async () => {
    await page.getByRole("button", { name: "Sign out" }).first().click();
    await page.getByRole("heading", { name: "Sign in" }).waitFor();
    const r = await page.evaluate(async () => (await fetch("/admin/api/projects")).status);
    assert.equal(r, 401);
  });

  assert.deepEqual(problems, []);
  const u = usability();
  assert.equal(u.problems.length, 0, `usability, ${u.problems.length} found:\n  ${u.problems.join("\n  ")}`);
  console.log(`ok   ${u.screens} screens usable at four widths, light and dark`);
  console.log(`ok   no console errors, page errors or dialogs`);
  console.log(`${passed} passed, 0 failed`);
} catch (err) {
  console.error("FAILED:", err instanceof Error ? err.message : err, problems);
  if (process.env.FAILSHOT) await (globalThis as { __page?: Page }).__page?.screenshot({ path: process.env.FAILSHOT, fullPage: true });
  process.exitCode = 1;
} finally {
  await browser.close();
  await admin.close();
}
