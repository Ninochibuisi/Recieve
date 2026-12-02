/**
 * The owner dashboard in a real browser, against the real admin server
 * (in-process Postgres, fake chain), signing in with Chrome's virtual
 * passkey device. Run: pnpm --filter @covanto/admin e2e
 */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { AesGcmSealer, type SqlClient } from "@covanto/engine";
import { chromium, type CDPSession, type Page } from "playwright";
import { buildAdminServer } from "../../../services/covanto-api/src/admin-server.ts";
import { addOwner, OwnerAuth, OwnerStore, totp, unbase32 } from "../../../services/covanto-api/src/owner.ts";
import { harness } from "../../../services/covanto-api/test/harness.ts";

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
const auth = new OwnerAuth(owner, { origin: ORIGIN, rpID: "localhost", rpName: "Covanto" }, { send: async (_to, subject) => void sent.push(subject) });
const admin = buildAdminServer({ engine: h.engine, payouts: h.payouts, auth, owner, publicUrl: "https://pay.example.com", dist: new URL("../dist", import.meta.url).pathname, alertsOn: true });
await admin.listen({ port: PORT, host: "127.0.0.1" });

// some history: one existing project with checkouts
const shop = await h.engine.registerMerchant({ name: "Northwind Audio", domain: "northwind.example", webhookUrl: "https://northwind.example/hooks", allowedOrigins: ["https://northwind.example"], settlement: { chain: "base", symbol: "USDC", address: ADDR } });
for (const [i, amt] of [12_900, 4_500, 89_000].entries()) await h.engine.createSession(shop.apiKey, { amount_cents: amt, reference: `Order ${1040 + i}` }, `seed-order-${i}`);

const problems: string[] = [];
const browser = await chromium.launch();
const shot = async (page: Page, name: string) => {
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
    await page.getByLabel("Webhook address").fill("https://senfive.com/api/covanto");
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
    assert.match(key, /^cvsk_test_/);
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
    await page.getByRole("heading", { name: "Keys" }).waitFor();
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
    await page.getByText(/This project is paused/).waitFor();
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

  await step("activity log records everything, with who did it", async () => {
    await page.getByRole("link", { name: "Activity" }).first().click();
    for (const a of ["Signed in", "First passkey added", "Project added", "API key replaced", "Project paused", "Recovery address changed"]) await page.getByText(a, { exact: true }).first().waitFor();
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
  console.log(`ok   no console errors, page errors or dialogs`);
  console.log(`${passed} passed, 0 failed`);
} catch (err) {
  console.error("FAILED:", err instanceof Error ? err.message : err, problems);
  process.exitCode = 1;
} finally {
  await browser.close();
  await admin.close();
}
