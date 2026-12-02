/**
 * The owner dashboard in a real browser, against the real admin server
 * (in-process Postgres, fake chain). Run: pnpm --filter @covanto/admin e2e
 */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { AesGcmSealer, type SqlClient } from "@covanto/engine";
import { chromium, type Page } from "playwright";
import { buildAdminServer } from "../../../services/covanto-api/src/admin-server.ts";
import { OwnerAuth, OwnerStore, setUpOwner, totp, unbase32 } from "../../../services/covanto-api/src/owner.ts";
import { harness } from "../../../services/covanto-api/test/harness.ts";

const PORT = 5391;
const SHOTS = process.env.SHOTS ?? "";
const ADDR = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";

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
const creds = await setUpOwner(owner);
const code = () => totp(unbase32(creds.totpSecret), Math.floor(Date.now() / 30_000));
const admin = buildAdminServer({ engine: h.engine, payouts: h.payouts, auth: new OwnerAuth(owner), owner, publicUrl: "https://pay.example.com", dist: new URL("../dist", import.meta.url).pathname, secure: false });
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

try {
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, deviceScaleFactor: SHOTS ? 2 : 1 });
  const page = await ctx.newPage();
  // 401s from the deliberately wrong codes below are expected; anything else is a problem
  page.on("console", (m) => m.type() === "error" && !/status of 401/.test(m.text()) && problems.push(`console: ${m.text()}`));
  page.on("pageerror", (e) => problems.push(`page: ${e.message}`));
  page.on("dialog", (d) => (problems.push(`dialog: ${d.message()}`), d.dismiss()));

  await step("sign-in refuses a wrong code and accepts the right one", async () => {
    await page.goto(`http://127.0.0.1:${PORT}/admin/`);
    await shot(page, "1-sign-in");
    await page.getByLabel("Password").fill(creds.password);
    await page.getByLabel("Code from your authenticator app").fill(code() === "000000" ? "111111" : "000000");
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByRole("alert").waitFor();
    assert.match(await page.getByRole("alert").innerText(), /don't match/);
    await page.getByLabel("Code from your authenticator app").fill(code());
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByRole("heading", { name: "Overview" }).waitFor();
    await shot(page, "2-overview");
  });

  await step("add a project: details, address check, code, secrets shown once", async () => {
    await page.getByRole("button", { name: "Add project" }).first().click();
    await page.getByRole("button", { name: "Continue" }).click();
    assert.ok(await page.getByText("Give it a name you'll recognise.").isVisible(), "validation shows");
    await page.getByLabel("Name").fill("Senfive");
    await page.getByLabel("Domain").fill("senfive.com");
    await page.getByLabel("Webhook address").fill("https://senfive.com/api/covanto");
    await page.getByLabel("Sites allowed to show the checkout").fill("https://senfive.com");
    await page.getByLabel(/Your wallet address/).fill(ADDR);
    await shot(page, "3-add-project");
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("heading", { name: "Check before adding" }).waitFor();
    const add = page.getByRole("button", { name: "Add project" }).last();
    assert.ok(await add.isDisabled(), "can't add before confirming the address");
    await page.getByText("This is my wallet, and I checked the address.").click();
    await shot(page, "4-check");
    await add.click();
    await page.getByRole("dialog").getByLabel("Code from your authenticator app").fill(code());
    await page.getByRole("heading", { name: "Project added" }).waitFor();
    const key = await page.locator(".secret-value").first().innerText();
    assert.match(key, /^cvsk_test_/);
    await shot(page, "5-secrets");
    assert.ok(await page.getByRole("button", { name: "Done" }).isDisabled(), "must confirm saving first");
    await page.getByText(/I've saved these/).click();
    await page.getByRole("button", { name: "Done" }).click();
    await page.getByRole("heading", { name: /Senfive/ }).waitFor();
    // and the key works
    const s = await h.session(key);
    assert.ok(s.id);
    assert.ok(!(await page.content()).includes(key), "secret not on the page afterwards");
  });

  await step("projects list and a project's payments", async () => {
    await page.getByRole("link", { name: "Projects", exact: true }).first().click();
    await page.getByText("Northwind Audio").waitFor();
    await shot(page, "6-projects");
    await page.getByText("Northwind Audio").click();
    await page.getByText("Order 1042").waitFor();
    await shot(page, "7-payments");
  });

  await step("replace a key and pause, each behind a fresh code", async () => {
    await page.getByRole("link", { name: "Settings" }).click();
    await page.getByRole("heading", { name: "Keys" }).waitFor();
    await shot(page, "8-settings");
    await page.getByRole("button", { name: "Replace" }).first().click();
    await page.getByRole("dialog").getByLabel("Code from your authenticator app").fill("123456" === code() ? "654321" : "123456");
    await page.getByRole("dialog").getByRole("alert").waitFor();
    await page.getByRole("dialog").getByLabel("Code from your authenticator app").fill(code());
    await page.getByRole("heading", { name: "New API key" }).waitFor();
    await page.getByText(/I've saved this/).click();
    await page.getByRole("button", { name: "Done" }).click();
    await page.getByRole("button", { name: "Pause project" }).click();
    await page.getByRole("dialog").getByLabel("Code from your authenticator app").fill(code());
    await page.getByText(/This project is paused/).waitFor();
    const r = await h.app.inject({ method: "POST", url: "/v1/sessions", headers: { authorization: `Bearer ${shop.apiKey}`, "idempotency-key": "paused-check-1" }, payload: { amount_cents: 500, reference: "x" } });
    assert.equal(r.statusCode, 401);
  });

  await step("activity log records everything", async () => {
    await page.getByRole("link", { name: "Activity" }).click();
    for (const a of ["Signed in", "Sign-in refused", "Project added", "API key replaced", "Project paused"]) await page.getByText(a, { exact: true }).first().waitFor();
    await shot(page, "9-activity");
  });

  await step("works at phone width", async () => {
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: SHOTS ? 3 : 1, storageState: await ctx.storageState() });
    const p = await phone.newPage();
    p.on("pageerror", (e) => problems.push(`page: ${e.message}`));
    await p.goto(`http://127.0.0.1:${PORT}/admin/#/`);
    await p.getByRole("heading", { name: "Overview" }).waitFor();
    const overflow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 0, `no sideways scroll (${overflow}px)`);
    await shot(p, "10-phone");
    await phone.close();
  });

  await step("sign out ends the session", async () => {
    await page.getByRole("button", { name: "Sign out" }).click();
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
