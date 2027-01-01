/**
 * The merchant dashboard in a real browser, against the real merchant server
 * (in-process Postgres, sandbox engine), with Chrome's virtual passkey device
 * and an inbox that keeps every email. Run: pnpm --filter @recievr/app e2e
 * (SHOTS=dir saves screenshots.)
 */
import { PHOTO } from "../../../packages/recievr-engine/test/pictures.js";
import { CardDesk, MemoryCardStore, Mollie, Stripe } from "../../../packages/recievr-cards/src/index.js";
import { Providers, SK } from "../../../packages/recievr-cards/test/providers.js";
import { CardService } from "../../../services/recievr-api/src/cards.ts";
import { settlementAsset } from "../../../packages/recievr-core/src/index.js";
import { BUYER, street } from "../../../packages/recievr-hold/test/street.js";
import { HoldService } from "../../../services/recievr-api/src/hold.ts";
import { usability, usable } from "../../../brand/test/usable.mjs";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { AesGcmSealer } from "@recievr/engine";
import { chromium, type CDPSession, type Page } from "playwright";
import { Accounts, AccountStore } from "../../../services/recievr-api/src/accounts.ts";
import { buildAppServer } from "../../../services/recievr-api/src/app-server.ts";
import { Shield } from "../../../services/recievr-api/src/shield.ts";
import { pgliteClient } from "../../../services/recievr-api/src/runtime.ts";
import { totp, unbase32 } from "../../../services/recievr-api/src/owner.ts";
import { harness } from "../../../services/recievr-api/test/harness.ts";

const PORT = 5392;
const ORIGIN = `http://localhost:${PORT}`;
const SHOTS = process.env.SHOTS ?? "";
const ADDR = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
const ME = "ada@northwind.example";

const SOLANA_WALLET = "9RgLusFPe3jZRBBK8LG49HngbRyT5XESKmydbP1G9YQR";
// Card providers in memory, speaking their real shapes.
const cardPages = new Providers();
let desk!: CardDesk;
// Protected payments on the real contract, on a chain of their own.
const BASE_USDC = settlementAsset("base", "USDC").address;
const st = await street({ dollarAt: BASE_USDC, at: Math.floor(Date.now() / 1000), tell: (id, n) => h.engine.holdSeen(id, n) });
let cards!: CardService;
let holds!: HoldService;
const h = await harness({
  sandbox: true,
  solanaWallets: [SOLANA_WALLET],
  cards: {
    held: (id) => desk.held(id),
    service: (engine, now) => {
      desk = new CardDesk({ store: new MemoryCardStore(), providers: [new Stripe(cardPages.fetch), new Mollie(cardPages.fetch)], live: false, now, returnTo: (id) => `https://pay.example/?session=${id}`, tell: (id, n) => engine.cardPaid(id, n), alert: () => undefined });
      return (cards = new CardService(engine, desk, true));
    },
  },
  hold: { at: { chain: "base", address: st.contract, token: BASE_USDC }, held: (id) => st.desk.held(id), service: (e) => (holds = new HoldService(e, st.desk, "https://pay.example")) },
});
const store = new AccountStore(pgliteClient(new PGlite()), new AesGcmSealer([["k1", Buffer.alloc(32, 7)]]), "e2e-pepper-".repeat(4));
await store.migrate();
const inbox: { to: string[]; subject: string; text: string }[] = [];
const accounts = new Accounts(store, { origin: ORIGIN, rpID: "localhost", rpName: "Recievr" }, { send: async (to, subject, text) => void inbox.push({ to, subject, text }) });
const shield = new Shield();
const LIVE_PORT = PORT + 1;
const LIVE = `http://localhost:${LIVE_PORT}`;
const LINK_SECRET = "e2e-link-secret-".repeat(3);
const app = buildAppServer({ cards, hold: st.desk, engine: h.engine, payouts: h.payouts, accounts, publicUrl: "https://pay.example", shield, otherDashboard: LIVE, testLink: { secret: LINK_SECRET }, dist: new URL("../dist", import.meta.url).pathname });
await app.listen({ port: PORT, host: "127.0.0.1" });
// The live dashboard: its own server, engine, database and accounts. Nothing is shared with test.
const lh = await harness({ livemode: true, freshPayouts: true });
const liveStore = new AccountStore(pgliteClient(new PGlite()), new AesGcmSealer([["k1", Buffer.alloc(32, 9)]]), "e2e-live-pepper-".repeat(3));
await liveStore.migrate();
const liveAccounts = new Accounts(liveStore, { origin: LIVE, rpID: "localhost", rpName: "Recievr" }, { send: async (to, subject, text) => void inbox.push({ to, subject, text }) }, Date.now, undefined, "live");
const liveApp = buildAppServer({ engine: lh.engine, payouts: lh.payouts, accounts: liveAccounts, publicUrl: "https://pay.example", shield: new Shield(), otherDashboard: ORIGIN, testLink: { url: ORIGIN, secret: LINK_SECRET }, dist: new URL("../dist", import.meta.url).pathname });
await liveApp.listen({ port: LIVE_PORT, host: "127.0.0.1" });
const PASS = "northwind harbour lantern 8";
const codeFor = (email: string) => [...inbox].reverse().find((m) => m.to.includes(email) && /code is \d{6}/.test(m.subject))?.subject.match(/\d{6}/)?.[0] ?? "";

const problems: string[] = [];
const browser = await chromium.launch();
const shot = async (page: Page, name: string) => {
  await usable(page, name);
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
};
let passed = 0;
/** No passkey on the account: the change is confirmed with the code we email. */
const confirmByEmail = async (page: Page, email: string) => {
  const c = page.getByRole("dialog", { name: "Confirm it's you" });
  await c.getByText(/We emailed a code/).waitFor();
  await c.getByLabel("Code").fill(codeFor(email));
  await c.getByRole("button", { name: "Confirm" }).click();
};
let current: Page | null = null;
const step = async (name: string, fn: () => Promise<void>) => {
  try {
    await fn();
  } catch (e) {
    // What the page showed when the step failed, for the log.
    if (current) console.error(`page at failure: ${current.url()}\n${(await current.locator("main").innerText().catch(() => "")).slice(0, 800)}`);
    throw e;
  }
  passed++;
  console.log(`ok   ${name}`);
};

async function passkeyDevice(page: Page) {
  const cdp: CDPSession = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  return { count: async () => (await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials.length };
}

/** Real pictures for the upload steps: our own test ones, or nicer ones for screenshots. */
const photos = process.env.PHOTOS ? process.env.PHOTOS.split(",") : [0, 1].map((i) => ({ name: `bag-${i}.jpg`, mimeType: "image/jpeg", buffer: Buffer.from(PHOTO, "base64") }));
const noSideScrollIn = async (page: Page, where: string) => {
  const w = await page.evaluate(() => document.documentElement.scrollWidth);
  assert.ok(w <= 320, `${where}: content is ${w}px wide at 320px`);
};
const noSideScroll = async (page: Page, where: string) => {
  const w = await page.evaluate(() => document.documentElement.scrollWidth);
  const wide = w <= 320 ? [] : await page.evaluate(() => [...document.querySelectorAll("body *")].filter((e) => e.getBoundingClientRect().right > 321 && !e.closest("pre")).slice(0, 5).map((e) => `${e.tagName.toLowerCase()}.${String(e.className).replace(/ /g, ".")}`));
  assert.ok(w <= 320, `${where}: content is ${w}px wide at 320px (${wide.join(", ")})`);
};

let recoveryCodes: string[] = [];
let expected400 = 0;
let firstKey = "";
try {
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, deviceScaleFactor: SHOTS ? 2 : 1 });
  const page = await ctx.newPage();
  const side = (name: string) => page.locator(".side").getByRole("link", { name, exact: true }).click();
  current = page;
  // 401s and 403s from deliberately refused steps are expected, and each 400 a step announces in expected400;
  // anything else is a problem
  page.on("console", (m) => {
    if (m.type() !== "error" || /status of (40[13]|428)/.test(m.text())) return;
    if (/status of 400/.test(m.text()) && expected400 > 0) return void expected400--;
    problems.push(`console: ${m.text()} ${m.location().url}`);
  });
  page.on("pageerror", (e) => problems.push(`page: ${e.message}`));
  page.on("dialog", (d) => void d.accept());
  const device = await passkeyDevice(page);

  await step("sign-up from the landing page: email, password and business, the emailed code, recovery codes, then a passkey", async () => {
    await page.goto(`${ORIGIN}/signup?email=${encodeURIComponent(ME)}&ref=FRIEND01`);
    await page.getByRole("heading", { name: "Create your Recievr account" }).waitFor();
    assert.equal(await page.getByLabel("Work email").inputValue(), ME);
    await page.getByLabel("Password", { exact: true }).fill(PASS);
    await page.getByLabel("Business name").fill("Northwind Audio");
    await shot(page, "1-signup-details");
    await page.getByRole("button", { name: "Create account" }).click();
    await page.getByRole("heading", { name: "Check your inbox" }).waitFor();
    await page.getByLabel("Code").fill("000000" === codeFor(ME) ? "111111" : "000000");
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("alert").filter({ hasText: /code isn't right/ }).waitFor();
    await page.getByLabel("Code").fill(codeFor(ME));
    await shot(page, "2-signup-code");
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("heading", { name: "Save your recovery codes" }).waitFor();
    recoveryCodes = await page.locator(".codes li").allTextContents();
    assert.equal(recoveryCodes.length, 10);
    await shot(page, "4-signup-codes");
    const go = page.getByRole("button", { name: "Continue" });
    assert.ok(await go.isDisabled(), "can't continue before saying the codes are saved");
    await page.getByLabel(/saved these somewhere safe/).check();
    await go.click();
    await page.getByRole("heading", { name: "Add a passkey" }).waitFor();
    await shot(page, "3-signup-passkey");
    await page.getByRole("button", { name: "Add a passkey" }).click();
    // no passkey yet, so the change is confirmed with an emailed code
    await page.getByRole("dialog").getByText(/We emailed a code/).waitFor();
    await page.getByRole("dialog").getByLabel("Code").fill(codeFor(ME));
    await page.getByRole("dialog").getByRole("button", { name: "Confirm" }).click();
    await page.getByRole("heading", { name: "Home" }).waitFor({ state: "attached" });
    assert.equal(await device.count(), 1);
    await shot(page, "5-dashboard-empty");
  });

  await step("a first test project: passkey touch, keys shown once, referral kept", async () => {
    await side("Projects");
    await page.getByRole("button", { name: "Create a test project" }).click();
    const d = page.getByRole("dialog");
    const next = d.getByRole("button", { name: "Continue" });
    assert.equal(await next.isDisabled(), true, "pick what it's for first");
    await shot(page, "6a-what-for");
    await d.getByText("Invoices for clients").click();
    await next.click();
    await d.getByLabel("Name").fill("Northwind");
    await d.getByLabel("Website").fill("northwind.example");
    await shot(page, "6b-about");
    await next.click();
    await d.getByLabel("Your wallet address").fill(ADDR);
    await shot(page, "6c-paid");
    await next.click();
    assert.match(await d.locator(".review").innerText(), /Northwind[\s\S]*Invoices for clients[\s\S]*0x90F79bf6/);
    await shot(page, "6-new-project");
    await d.getByRole("button", { name: "Create project" }).click();
    await page.getByRole("heading", { name: "Northwind is ready" }).waitFor();
    const key = await page.locator(".secret-v").first().textContent();
    assert.match(key ?? "", /^rcsk_test_/);
    firstKey = key ?? "";
    await shot(page, "7-keys-once");
    await page.getByRole("button", { name: "I've saved them" }).click();
    await page.getByText("northwind.example").first().waitFor();
    const acct = await store.byEmail(ME);
    const org = await store.org((await store.membershipsOf(acct?.id as string))[0]?.orgId as string);
    assert.equal(org?.projects.length, 1);
    assert.equal(org?.referral, "FRIEND01", "the landing page's referral code waits on the organisation");
    await shot(page, "8-projects");
  });

  /** Pays whatever a link asks for now, by marking its checkout paid as the engine's own store would hold it. */
  const payLink = async (id: string) => {
    const sid = new URL((await h.engine.openLink(id, "9.9.9.9")).checkout_url).searchParams.get("session") as string;
    const { value, version } = (await h.store.getSession(sid))!;
    await h.store.saveSession({ ...value, state: "settled" }, version, []);
  };

  await step("someone with no website or server sets up a shop, and is shown nothing for developers", async () => {
    await page.getByRole("button", { name: /New (test )?project/ }).first().click();
    const d = page.getByRole("dialog");
    await d.getByText("Sell from a link", { exact: true }).click();
    await d.getByRole("button", { name: "Continue" }).click();
    assert.equal(await d.getByLabel("Website").count(), 0);
    await d.getByLabel("Your shop's name").fill("Ada Bags");
    await shot(page, "8a1-no-website");
    await d.getByRole("button", { name: "Continue" }).click();
    await d.getByLabel("Your wallet address").fill(ADDR);
    await d.getByRole("button", { name: "Continue" }).click();
    assert.equal(await d.getByLabel("Webhook address").count(), 0);
    await d.getByRole("button", { name: "Create project" }).click();
    await page.getByRole("heading", { name: "Make your first sale page" }).waitFor();
    assert.equal(await page.getByText(/rcsk_/).count(), 0, "no keys");
    await shot(page, "8a2-shop-ready");
    await page.getByRole("link", { name: "Make a sale page" }).click();
    await page.getByRole("button", { name: "Make sale page" }).waitFor();
    await side("Projects");
    await page.getByRole("heading", { name: "Projects" }).waitFor();
  });

  await step("a project's own page: how to take a first payment, then the payment itself", async () => {
    await page.locator(".shop").filter({ hasText: "Northwind" }).first().click();
    await page.getByRole("heading", { name: "Finish setting up" }).waitFor();
    assert.match(await page.locator("pre.code").first().innerText(), /rcsk_test_[\s\S]*invoice\.number/, "a sample for invoices, with this project's key id");
    assert.match(await page.locator("pre.code").nth(1).innerText(), /\/v1\/sessions[\s\S]*rcsk_test_/, "and the call to make");
    await page.getByRole("button", { name: "Send test event" }).click();
    await page.getByText(/Your server took the test event/).waitFor();
    await shot(page, "8b-project-empty");
    const key = firstKey;
    await h.engine.createSession(key, { amount_cents: 4900, reference: "order-1001" }, "e2e-order-1001");
    await side("Projects");
    await page.locator(".shop").first().click();
    const row = page.locator(".pay").filter({ hasText: "order-1001" });
    await row.waitFor();
    assert.match(await row.innerText(), /Waiting[\s\S]*\$49\.00/);
    await shot(page, "8c-project-payments");
    // checkout settings: networks, how long it stays open, colour
    await page.locator(".subtabs").getByRole("link", { name: "Settings" }).click();
    const net = page.getByRole("checkbox").first();
    await net.uncheck();
    await page.getByLabel("Open for").selectOption("30");
    await page.getByLabel("Your customer pays it, added to the price").check();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByText("Saved", { exact: true }).waitFor();
    const saved = (await h.engine.merchant((await h.engine.merchants())[0]!.id)).settings;
    assert.equal(saved?.checkoutMinutes, 30);
    assert.equal(saved?.customerPaysFee, true);
    assert.ok(saved?.networks && saved.networks.length > 0, "one network unticked, the rest kept");
    await shot(page, "8d-checkout-settings");
    // a payment link and an invoice
    await page.locator(".subtabs").getByRole("link", { name: "Payment links" }).click();
    await page.getByRole("button", { name: "New link" }).click();
    await page.getByLabel("What they're paying for").fill("Studio tote bag");
    await page.getByLabel("Amount, dollars").fill("25");
    await page.getByRole("button", { name: "Make link" }).click();
    await page.getByText("Studio tote bag").waitFor();
    await page.getByRole("button", { name: "New link" }).click();
    await page.getByRole("radio", { name: "Invoice" }).click();
    await page.getByLabel("What it's for").fill("Mixing, March");
    await page.getByLabel("Amount, dollars").fill("1,200");
    await page.getByLabel("Invoice number").fill("inv-2026-014");
    await page.getByRole("button", { name: "Make invoice" }).click();
    await page.getByText("Mixing, March").waitFor();
    // a donation link: the customer chooses, between a lowest and highest, and it stops after 50 payments
    await page.getByRole("button", { name: "New link" }).click();
    await page.getByLabel("What they're paying for").fill("Support the studio");
    await page.getByRole("checkbox", { name: /Customer chooses the amount/ }).check();
    await page.getByLabel("Lowest, dollars").fill("3");
    await page.getByLabel("Highest, dollars").fill("500");
    await page.getByLabel("Stop after this many payments").fill("50");
    await page.getByRole("button", { name: "Make link" }).click();
    await page.getByText("$3.00 to $500.00, customer chooses").waitFor();
    // an itemised invoice, emailed to the customer
    await page.getByRole("button", { name: "New link" }).click();
    await page.getByRole("radio", { name: "Invoice" }).click();
    await page.getByLabel("What it's for").fill("Order 77");
    await page.getByRole("checkbox", { name: /List what's on the invoice/ }).check();
    await page.getByLabel("Description", { exact: true }).fill("Headphones");
    await page.getByLabel("Quantity", { exact: true }).fill("2");
    await page.getByLabel("Price each, dollars").fill("120");
    await page.getByText("Total $240.00").waitFor();
    await page.getByLabel("Email it to").fill("sam@customer.example");
    await page.getByLabel("Due by").fill(new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10));
    await shot(page, "8e2-invoice-lines");
    await page.getByRole("button", { name: "Make and email invoice" }).click();
    await page.getByText("Invoice made and emailed to sam@customer.example.").waitFor();
    await page.getByText(/reminders on/).waitFor();
    await page.getByRole("button", { name: "Stop reminders" }).click();
    await page.getByText(/reminders off/).waitFor();
    const made = await h.engine.links((await h.engine.merchants())[0]!.id);
    assert.deepEqual(
      made.map((l) => [l.label, l.amountCents, l.once]),
      [["Order 77", 24_000, true], ["Support the studio", 0, false], ["Mixing, March", 120_000, true], ["Studio tote bag", 2_500, false]],
    );
    const donate = made.find((l) => l.label === "Support the studio")!;
    assert.deepEqual([donate.custom, donate.maxPayments], [{ minCents: 300, maxCents: 50_000 }, 50]);
    // every live link has a code to print or show on a screen
    await page.locator(".rows li").filter({ hasText: "Studio tote bag" }).getByRole("button", { name: "QR code" }).click();
    await page.getByRole("img", { name: "Code to scan to pay for Studio tote bag" }).waitFor();
    await shot(page, "8e3-link-qr");
    await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
    await shot(page, "8e-payment-links");
    // an invoice in parts: a deposit now, the balance once it's paid
    await page.getByRole("button", { name: "New link" }).click();
    await page.getByRole("radio", { name: "Invoice" }).click();
    await page.getByLabel("What it's for").fill("Album artwork");
    await page.getByLabel("Amount, dollars", { exact: true }).fill("400");
    await page.getByRole("checkbox", { name: /Take it in parts/ }).check();
    await page.getByLabel("Part 1 amount, dollars").fill("400");
    await page.getByRole("button", { name: "Make invoice" }).click();
    await page.getByText("Leave at least $1 for the last part.").waitFor();
    await page.getByLabel("Part 1 amount, dollars").fill("100");
    await page.getByText("What's left: $300.00").waitFor();
    await shot(page, "8e4-invoice-parts");
    assert.equal(await page.getByText("Leave at least $1 for the last part.").count(), 0, "what was wrong before is gone once it's changed");
    await page.getByRole("button", { name: "Make invoice" }).click();
    const art = page.locator(".rows li").filter({ hasText: "Album artwork" });
    await art.getByText(/0 of 2 parts paid · Deposit \$100\.00 to pay/).waitFor();
    assert.equal(await art.getByRole("button", { name: /Ask for/ }).count(), 0, "the balance can't be asked for before the deposit is paid");
    const artLink = (await h.engine.links((await h.engine.merchants())[0]!.id)).find((l) => l.label === "Album artwork")!;
    await payLink(artLink.id);
    await page.reload();
    await art.getByRole("button", { name: "Ask for Balance" }).click();
    await page.getByLabel("Email it to").fill("sam@customer.example");
    await shot(page, "8e5-ask-balance");
    await page.getByRole("button", { name: "Ask for $300.00" }).click();
    await page.getByText("Balance asked for and emailed to sam@customer.example.").waitFor();
    await art.getByText(/1 of 2 parts paid · Balance \$300\.00 to pay/).waitFor();
    await shot(page, "8e6-parts-list");
    // a sale page: photos, a description and where to deliver, seen by a customer on a phone
    await page.getByRole("button", { name: "New link" }).click();
    await page.getByLabel("What they're paying for").fill("Leather tote bag");
    await page.getByLabel("Amount, dollars", { exact: true }).fill("120");
    await page.getByRole("checkbox", { name: /Make it a sale page/ }).check();
    await page.getByRole("button", { name: "Make sale page" }).click();
    await page.getByText("Add a photo or a description for the sale page.").waitFor();
    await page.getByLabel("Photos", { exact: true }).setInputFiles({ name: "notes.jpg", mimeType: "image/jpeg", buffer: Buffer.from("not a picture") });
    await page.getByText(/isn't a picture this browser can open/).waitFor();
    await page.getByLabel("Photos", { exact: true }).setInputFiles(photos);
    await page.getByRole("img", { name: "Photo 2" }).waitFor();
    await page.getByRole("textbox", { name: "Description" }).fill("Full-grain leather, brown. 40 by 32 cm.\nMade in Lagos, sent within 3 days.");
    await shot(page, "8f1-sale-form");
    await page.getByRole("button", { name: "Make sale page" }).click();
    await page.getByText("Sale page made. Copy its link to share it.").waitFor();
    const bag = page.locator(".rows li").filter({ hasText: "Leather tote bag" });
    await bag.getByText(/Sale page · opened 0 times/).waitFor();
    // the shop's own look
    await page.locator(".subtabs").getByRole("link", { name: "Settings" }).click();
    const shop = page.locator("[data-testid=shop-profile]");
    await shop.getByLabel("Logo", { exact: true }).setInputFiles(photos[0]!);
    await shop.getByRole("img", { name: "Logo" }).waitFor();
    await shop.getByLabel("About your shop").fill("Bags made by hand in Yaba.");
    await shop.getByLabel("Instagram").fill("@northwind.bags");
    await shop.getByRole("button", { name: "Save shop profile" }).click();
    await shop.getByText("Saved", { exact: true }).waitFor();
    await shot(page, "8f2-shop-profile");
    await page.setViewportSize({ width: 320, height: 800 });
    await noSideScroll(page, "shop profile");
    await page.setViewportSize({ width: 1360, height: 900 });
    // what a buyer sees
    const sale = (await h.engine.links((await h.engine.merchants())[0]!.id)).find((l) => l.label === "Leather tote bag")!;
    const shopAt = await h.app.listen({ port: 0, host: "127.0.0.1" });
    const buyerCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: SHOTS ? 2 : 1 });
    const buyer = await buyerCtx.newPage();
    const buyerProblems: string[] = [];
    buyer.on("console", (m) => m.type() === "error" && buyerProblems.push(m.text()));
    await buyer.goto(`${shopAt}/l/${sale.id}`);
    await buyer.getByRole("heading", { name: "Leather tote bag" }).waitFor();
    assert.ok(await buyer.evaluate(() => [...document.images].every((i) => i.loading === "lazy" || (i.complete && i.naturalWidth > 0))), "photos load");
    const second = await buyer.getByRole("img", { name: /photo 2 of 2/ }).boundingBox();
    assert.ok(second && second.x < 380, "the next photo peeks in, so a buyer knows to swipe");
    await shot(buyer, "8f3-sale-phone");
    await buyer.setViewportSize({ width: 320, height: 700 });
    await noSideScrollIn(buyer, "sale page");
    await buyer.setViewportSize({ width: 1280, height: 900 });
    await shot(buyer, "8f4-sale-desktop");
    await buyer.getByLabel("Your name").fill("Ada Obi");
    await buyer.getByLabel("Phone or email").fill("call me");
    await buyer.getByLabel("Delivery address").fill("12 Marina Road, Lagos");
    assert.deepEqual(buyerProblems, []);
    await buyer.getByRole("button", { name: "Pay $120" }).click();
    await buyer.getByRole("alert").getByText(/phone number or email/).waitFor();
    assert.equal(await buyer.getByLabel("Delivery address").inputValue(), "12 Marina Road, Lagos");
    await buyer.getByLabel("Phone or email").fill("+234 803 000 0000");
    // the checkout itself lives at an address this test doesn't serve; being sent there is what matters
    const sent = buyer.waitForRequest((r) => r.url().startsWith("https://checkout.recievr.test/"));
    await buyer.getByRole("button", { name: "Pay $120" }).click();
    await sent;
    await buyerCtx.close();
    await page.locator(".subtabs").getByRole("link", { name: "Payment links" }).click();
    await bag.getByRole("button", { name: "Edit the page for Leather tote bag" }).click();
    await page.getByRole("button", { name: "Remove photo 2" }).click();
    await page.getByRole("button", { name: "Save page" }).click();
    await page.getByText("Sale page saved.").waitFor();
    // a billing plan: a monthly invoice emailed to one customer
    await page.getByRole("button", { name: "New plan" }).click();
    await page.getByRole("button", { name: "Make plan" }).click();
    await page.getByText("Give the plan a name your customer will recognise.").waitFor();
    await page.getByLabel("Name", { exact: true }).last().fill("Monthly support");
    await page.getByLabel("Amount", { exact: true }).last().fill("250");
    await page.getByLabel("Customer's email").fill("billing@customer.example");
    await page.getByLabel("Stop after").fill("12");
    await page.getByRole("button", { name: "Make plan" }).click();
    await page.getByText("Plan made. The first invoice goes to billing@customer.example in the next few minutes.").waitFor();
    await page.locator(".plan-row").filter({ hasText: "Monthly support" }).getByText("$250.00 every month").waitFor();
    await shot(page, "8e6-billing-plans");
    // the till: type an amount, show the code, and follow the sale
    await page.locator(".subtabs").getByRole("link", { name: "Point of sale" }).click();
    for (const k of ["2", "4", "5", "0"]) await page.locator(".till-keys").getByRole("button", { name: k, exact: true }).click();
    await page.getByRole("button", { name: "Delete last digit" }).click();
    await page.keyboard.type("0");
    await page.getByLabel("Note for your records (optional)").fill("Table 4");
    await shot(page, "8e4-till-keypad");
    await page.getByRole("button", { name: "Charge $24.50" }).click();
    await page.getByRole("img", { name: /^Code to scan to pay \$24\.\d\d to / }).waitFor();
    await page.getByRole("heading", { name: "Scan to pay" }).waitFor();
    await shot(page, "8e5-till-code");
    await page.setViewportSize({ width: 320, height: 800 });
    await noSideScroll(page, "till");
    await page.setViewportSize({ width: 1360, height: 900 });
    await page.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("button", { name: "Charge $0.00" }).waitFor();
    // a Bitcoin payout address: confirmed with a passkey touch, then held for 24 hours before customers see Bitcoin
    await page.locator(".subtabs").getByRole("link", { name: "Payouts" }).click();
    // more networks: the main address is filled in, and nothing is picked for them
    await page.getByRole("button", { name: "Add networks" }).click();
    const nets = page.locator("[data-testid=network-payouts]");
    assert.ok(await nets.getByRole("button", { name: "Save networks" }).isDisabled(), "nothing picked yet");
    await nets.getByRole("checkbox", { name: /^Polygon/ }).check();
    await nets.getByRole("checkbox", { name: /^Optimism|^OP/ }).check();
    await nets.getByRole("button", { name: "Save networks" }).click();
    await nets.getByRole("button", { name: "Remove Polygon" }).waitFor();
    await shot(page, "8e6-networks");
    await page.setViewportSize({ width: 320, height: 800 });
    await noSideScroll(page, "payout networks");
    await page.setViewportSize({ width: 1360, height: 900 });
    // an income record to share, switched off again
    await page.getByRole("button", { name: "Share an income record" }).click();
    await page.getByLabel("Who it's for").fill("First Bank loan");
    await page.getByRole("button", { name: "Make the link" }).click();
    await page.getByText(/\/i\/mer_/).waitFor();
    await shot(page, "8e8-income");
    await page.getByRole("button", { name: "Turn off First Bank loan" }).click();
    await page.getByText("Nothing shared.").waitFor();
    // Solana: its own address, refused unless a wallet is really there.
    const sol = page.locator("[data-testid=network-payouts]");
    await sol.getByRole("button", { name: "Add Solana" }).click();
    await sol.getByLabel("Your Solana address").fill("0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc");
    assert.ok(await sol.getByRole("button", { name: "Save Solana address" }).isDisabled(), "not a Solana address");
    await sol.getByLabel("Your Solana address").fill("9RgLusFPe3jZRBBK8LG49HngbRyT5XESKmydbP1G9YQS");
    expected400++;
    await sol.getByRole("button", { name: "Save Solana address" }).click();
    await sol.getByText(/find a wallet at that Solana address/).waitFor();
    await shot(page, "8e9-solana-typo");
    await sol.getByLabel("Your Solana address").fill(SOLANA_WALLET);
    await sol.getByRole("button", { name: "Save Solana address" }).click();
    await sol.getByText(SOLANA_WALLET).waitFor();
    await sol.getByRole("button", { name: "Change Solana address" }).waitFor();
    await sol.scrollIntoViewIfNeeded();
    await shot(page, "8e9b-solana-on");
    await page.getByRole("heading", { name: "Bitcoin payouts" }).waitFor();
    await page.getByRole("button", { name: "Add a Bitcoin address" }).click();
    await page.getByLabel("Your Bitcoin address").fill("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4");
    await page.getByRole("button", { name: "Save address" }).click();
    await page.getByText(/New addresses wait 24 hours/).waitFor();
    await page.locator("[data-testid=coin-payout]").getByText("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4").waitFor();
    await shot(page, "8e7-bitcoin-payout");
    await page.setViewportSize({ width: 320, height: 800 });
    await noSideScroll(page, "project page");
    await page.setViewportSize({ width: 1360, height: 900 });
    await side("Home");
    await page.locator(".pay").filter({ hasText: "order-1001" }).waitFor();
    await shot(page, "8f-home");
    // every payment in one place, and one payment's full record
    await side("Payments");
    await page.getByRole("heading", { name: "Payments" }).waitFor();
    await page.locator(".pay").filter({ hasText: "order-1001" }).waitFor();
    await page.getByLabel("Search payments").fill("nothing-like-this");
    await page.getByText("No payments match").waitFor();
    await page.getByLabel("Search payments").fill("1001");
    await shot(page, "8g-payments");
    await page.locator(".pay").filter({ hasText: "order-1001" }).click();
    await page.getByRole("heading", { name: "Details" }).waitFor();
    await page.getByText("Checkout opened").waitFor();
    assert.match(await page.locator(".details").innerText(), /Price\s*\$49\.00/);
    assert.equal(await page.getByRole("button", { name: "Get proof link" }).count(), 0, "nothing to prove until it's paid");
    await shot(page, "8h-payment");
    await side("Projects");
    await page.getByRole("heading", { name: "Projects" }).waitFor();
  });

  await step("developers: a limited key, and the log of calls the server made", async () => {
    await page.locator(".shop").first().click();
    await page.locator(".subtabs").getByRole("link", { name: "Developers" }).click();
    await page.getByRole("heading", { name: "Code samples" }).waitFor();
    await page.getByRole("tab", { name: "Python" }).click();
    assert.match(await page.locator(".sample pre").filter({ hasText: "urllib" }).innerText(), /\/v1\/sessions[\s\S]*Idempotency-Key/, "the checkout call in Python");
    assert.match(await page.locator(".sample pre").filter({ hasText: "hmac" }).innerText(), /compare_digest/, "and the signature check");
    await page.getByRole("heading", { name: "Limited keys" }).waitFor();
    await page.getByLabel("Name", { exact: true }).fill("Store plugin");
    await page.getByRole("checkbox", { name: "Read checkouts" }).uncheck();
    await page.getByRole("button", { name: "Make a limited key" }).click();
    await page.getByRole("heading", { name: "Your new limited key" }).waitFor();
    const limited = (await page.locator(".secret-v").first().textContent()) ?? "";
    assert.match(limited, /^rcrk_test_/);
    await page.getByRole("button", { name: /I've saved/ }).click();
    await page.getByRole("cell", { name: /Store plugin/ }).waitFor();
    const call = (key: string, ref: string) => h.app.inject({ method: "POST", url: "/v1/sessions", headers: { authorization: `Bearer ${key}`, "idempotency-key": `e2e-log-${ref}` }, payload: { amount_cents: 1_500, reference: ref } });
    assert.equal((await call(limited, "order-2001")).statusCode, 201, "it can create checkouts");
    assert.equal((await h.app.inject({ method: "GET", url: "/v1/balance", headers: { authorization: `Bearer ${limited}` } })).statusCode, 403, "and nothing else");
    await new Promise((r) => setTimeout(r, 100));
    await page.getByRole("button", { name: "Refresh" }).click();
    await page.getByText("GET /v1/balance").waitFor();
    assert.match(await page.locator("tr").filter({ hasText: "GET /v1/balance" }).innerText(), /Refused[\s\S]*403/);
    await page.getByLabel("Failed only").check();
    assert.equal(await page.getByText("POST /v1/sessions").count(), 0, "the call that worked is hidden");
    await page.getByLabel("Failed only").uncheck();
    // webhook: turn an update off, then send a sample of one
    await page.getByRole("checkbox", { name: /Balance topped up/ }).uncheck();
    await page.getByRole("button", { name: "Save updates" }).click();
    await page.getByText("Saved", { exact: true }).waitFor();
    const events = (await h.engine.merchant((await h.engine.merchants())[0]!.id)).webhookEvents ?? [];
    assert.ok(events.length > 0 && !events.includes("balance.credited"), "the one unticked is off, the rest stay");
    await page.getByLabel("Sample event").selectOption("checkout.session.underpaid");
    await page.getByRole("button", { name: "Send sample" }).click();
    await page.getByText(/Your server took it/).waitFor();
    await shot(page, "8i-developers");
    await page.getByRole("button", { name: "Turn off" }).click();
    await page.getByRole("cell", { name: /Store plugin/ }).waitFor({ state: "detached" });
    assert.equal((await call(limited, "order-2002")).statusCode, 401, "a key turned off stops at once");
    await side("Projects");
    await page.getByRole("heading", { name: "Projects" }).waitFor();
  });

  await step("customers and refunds: a named customer, a refund sent from the business's wallet and checked", async () => {
    const made = await h.app.inject({ method: "POST", url: "/v1/sessions", headers: { authorization: `Bearer ${firstKey}`, "idempotency-key": "e2e-customer-1" }, payload: { amount_cents: 8_000, reference: "order-3001", customer: { id: "cus_3001", email: "grace@example.com", name: "Grace Hopper" } } });
    assert.equal(made.statusCode, 201, made.body);
    const sid = (made.json() as { id: string }).id;
    // This project settles on a network the test chain doesn't simulate, so the payment is marked paid directly.
    const st = (await h.store.getSession(sid))!;
    await h.store.saveSession({ ...st.value, state: "settled" }, st.version, []);
    await side("Customers");
    await page.getByRole("heading", { name: "Customers" }).waitFor();
    const row = page.locator(".pay").filter({ hasText: "Grace Hopper" });
    await row.waitFor();
    assert.match(await row.innerText(), /\$80\.80/, "the price plus the fee the customer paid");
    await shot(page, "8j-customers");
    await row.click();
    await page.getByRole("heading", { name: "Grace Hopper" }).waitFor();
    await page.locator(".pay").filter({ hasText: "order-3001" }).click();
    await page.getByRole("heading", { name: "Refunds" }).waitFor();
    await page.getByRole("button", { name: "Get proof link" }).click();
    await page.getByText(/\/p\/sess_/).waitFor();
    await page.getByLabel("Amount, dollars").fill("25");
    // By default the customer gives their own address through a link: nothing is typed by hand.
    assert.equal(await page.getByLabel(/Customer's USDC address/).count(), 0, "no address field while asking by link");
    await page.getByRole("button", { name: "Make a refund link" }).click();
    await page.getByText("Waiting for the customer's address").waitFor();
    const linkText = await page.locator(".refund .mono", { hasText: "/r/" }).innerText();
    await shot(page, "8k0-refund-link");
    // The customer opens it and pastes their address twice.
    const path = new URL(linkText, "https://pay.example").pathname;
    const answered = await h.app.inject({ method: "POST", url: path, headers: { "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams({ address: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC", again: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" }).toString() });
    assert.equal(answered.statusCode, 200, answered.body);
    await page.reload();
    await page.getByText("Waiting for your transfer").waitFor();
    assert.match(await page.locator(".refund").first().innerText(), /send exactly 25 USDC/);
    await page.getByLabel("Transaction ID").fill("0x" + "ef".repeat(32));
    await page.getByRole("button", { name: "Check transfer" }).click();
    await page.locator(".refund .badge", { hasText: "Refunded" }).waitFor();
    await page.getByText("Refunded so far: $25.00.").waitFor();
    await shot(page, "8k-refund");
    await side("Payouts");
    await page.getByRole("heading", { name: "Statements" }).waitFor();
    const month = page.locator("tbody tr").first();
    assert.match(await month.innerText(), /\$181\.81/, "the paid checkout is on this month's statement");
    const [file] = await Promise.all([page.waitForEvent("download"), month.getByRole("button", { name: /Download/ }).click()]);
    const csv = await (await import("node:fs/promises")).readFile((await file.path()) as string, "utf8");
    assert.match(csv, /order-3001[\s\S]*"80\.80"[\s\S]*"25\.00"/, "each payment with its refund");
    assert.match(csv, /"Total"/);
    await shot(page, "8l-payouts");
    await side("Projects");
    await page.getByRole("heading", { name: "Projects" }).waitFor();
  });

  await step("cards: a key that's wrong is explained, one that works is connected, and a sale's refund and dispute show", async () => {
    const id = (await h.store.listMerchants())[0]!.id;
    await page.goto(`${ORIGIN}/#/projects/${id}/payouts`);
    const box = page.locator("[data-testid=cards]");
    await box.getByRole("button", { name: "Connect Stripe" }).click();
    await box.getByLabel("Your Stripe key").fill("sk_test_everything_allowed_0000000000");
    await box.getByRole("button", { name: "Connect", exact: true }).waitFor();
    await shot(page, "15a-cards-key");
    expected400++;
    await box.getByRole("button", { name: "Connect", exact: true }).click();
    await box.getByText(/That isn't a key we can use/).waitFor();
    await box.getByLabel("Your Stripe key").fill(SK);
    await box.getByRole("button", { name: "Connect", exact: true }).click();
    await box.getByText("In use").waitFor();
    assert.ok(!(await page.content()).includes(SK), "the key is gone from the page");
    h.advance(5 * 60_000); // The test clock stands still otherwise.
    const made = await h.engine.tillCheckout(id, 4_200, "Card sale", "acc_test");
    await cards.start(new URL(made.checkout_url).hash.slice(1));
    cardPages.pay(cardPages.only().id, { refunded: 1_200 });
    h.advance(120_000);
    await desk.tick();
    await page.goto(`${ORIGIN}/#/payments/${id}/${made.id}`);
    await page.getByText("Card, through Stripe").waitFor();
    assert.match((await page.locator(".pay-top").innerText()).replace(/\s/g, ""), /^\$42\.00/, "the amount at the top is what was charged");
    await page.getByText(/\$12\.00 of \$42\.00 refunded/).waitFor();
    assert.equal(await page.getByText("On the network").count(), 0, "nothing about networks for a card");
    await shot(page, "15b-card-refunded");
    cardPages.pay(cardPages.only().id, { disputed: true });
    h.advance(2 * 86_400_000);
    await desk.tick();
    await page.reload();
    await page.getByRole("heading", { name: "Disputed" }).waitFor();
    await shot(page, "15c-card-disputed");
    await page.goto(`${ORIGIN}/#/projects/${id}/payouts`);
    await box.getByText(/1 of 1 card payments in the last 90 days was disputed/).waitFor();
    await shot(page, "15d-cards-on");
    await page.setViewportSize({ width: 320, height: 800 });
    await noSideScroll(page, "card accounts");
    await page.setViewportSize({ width: 1360, height: 900 });
    await box.getByRole("button", { name: "Remove Stripe" }).click();
    await box.getByRole("button", { name: "Connect Stripe" }).waitFor();
  });

  await step("protected payments: switched on in settings, sent, disputed and answered, and never shown as yours too soon", async () => {
    const id = (await h.store.listMerchants())[0]!.id;
    await page.goto(`${ORIGIN}/#/projects/${id}/settings`);
    await page.getByLabel("Let buyers' money wait until the order arrives").check();
    await page.getByLabel("Days you have to send").fill("4");
    await shot(page, "16a-protect-setting");
    await page.locator("form").filter({ hasText: "Protected payments" }).getByRole("button", { name: "Save" }).click();
    await page.getByText("Saved", { exact: true }).waitFor();
    const made = await h.engine.tillCheckout(id, 9_000, "Blue jacket", "acc_test");
    const r = await st.sign(BUYER, await holds.start(new URL(made.checkout_url).hash.slice(1), BUYER, "buyer@x.test"));
    assert.ok(r.ok, r.error);
    await st.look();
    await page.goto(`${ORIGIN}/#/payments/${id}/${made.id}`);
    const box = page.locator("[data-testid=protected]");
    await box.getByRole("heading", { name: "Send this order" }).waitFor();
    assert.match(await page.locator(".slip-foot").innerText(), /Paid, protected\. Send it/);
    assert.ok(!(await page.content()).toLowerCase().includes(BUYER), "the buyer's wallet isn't the shop's to see");
    await shot(page, "16b-protect-send");
    await box.getByLabel("Tracking (optional)").fill("DHL 4471 9920");
    await box.getByRole("button", { name: "I've sent it" }).click();
    await box.getByText(/Saved\. This changes once/).waitFor();
    await st.look();
    await page.reload();
    await box.getByRole("heading", { name: "Waiting for the buyer" }).waitFor();
    await box.getByText("Sent with: DHL 4471 9920").waitFor();
    const tx = await st.desk.call(made.id, "dispute");
    await st.run(BUYER, tx.to, tx.data);
    await st.look();
    await st.desk.say(made.id, "buyer", "The zip is broken <b>!</b>");
    await page.reload();
    await box.getByText("The zip is broken <b>!</b>").waitFor();
    await box.getByLabel("Your answer").fill("It was checked before packing.");
    await shot(page, "16c-protect-dispute");
    await page.setViewportSize({ width: 320, height: 800 });
    await noSideScroll(page, "a disputed payment");
    await page.setViewportSize({ width: 1360, height: 900 });
    await box.getByRole("button", { name: "Send answer" }).click();
    await box.getByText("It was checked before packing.", { exact: true }).waitFor();
  });

  await step("team: invite someone as a viewer", async () => {
    await side("Team");
    await page.getByRole("heading", { name: "Team" }).waitFor();
    await page.getByLabel("Email", { exact: true }).fill("val@northwind.example");
    await page.getByLabel("Role").selectOption("viewer");
    await page.getByRole("button", { name: "Send invitation" }).click();
    await page.getByText("Invitation sent to val@northwind.example").waitFor();
    assert.ok(inbox.some((m) => m.to.includes("val@northwind.example") && /invite#/.test(m.text)));
    await shot(page, "9-team");
  });

  await step("security: new recovery codes after a passkey touch", async () => {
    await side("Security");
    await page.getByRole("heading", { name: "Security" }).waitFor();
    // email alerts: an owner starts with all three, and turns payments off
    const paidBox = page.getByRole("checkbox", { name: /Each payment/ });
    await paidBox.waitFor();
    assert.equal(await paidBox.isChecked(), true);
    await paidBox.uncheck();
    await page.getByText("Saved", { exact: true }).waitFor();
    const acct = (await store.byEmail(ME))!;
    const member = (await store.membershipsOf(acct.id))[0]!;
    assert.deepEqual(member.alerts, { paid: false, attention: true, webhooks: true });
    await page.getByRole("button", { name: "Make new codes" }).click();
    await page.locator(".codes li").first().waitFor();
    const fresh = await page.locator(".codes li").allTextContents();
    assert.equal(fresh.length, 10);
    assert.notDeepEqual(fresh, recoveryCodes);
    recoveryCodes = fresh;
    await shot(page, "10-security");
  });

  await step("sign out, then back in with the passkey", async () => {
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await page.getByRole("heading", { name: "Sign in" }).waitFor();
    assert.equal(await page.getByLabel("Email").inputValue(), ME, "the address is remembered");
    await shot(page, "11-signin");
    await page.getByLabel("Password", { exact: true }).fill(PASS);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("heading", { name: "Home" }).waitFor({ state: "attached" });
  });

  await step("recovery starts a 72-hour wait, and the emailed link cancels it", async () => {
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await page.getByRole("link", { name: "Lost access" }).click();
    await page.getByRole("heading", { name: "Recover your account" }).waitFor();
    await page.getByRole("button", { name: "Email me a code" }).click();
    await page.getByLabel("Code from the email").fill(codeFor(ME));
    await page.getByLabel("One of your recovery codes").fill(recoveryCodes[0] as string);
    await page.getByRole("button", { name: "Start recovery" }).click();
    await page.getByRole("heading", { name: "Recovery has started" }).waitFor();
    await shot(page, "12-recovery-waiting");
    const cancel = inbox.find((m) => /recover\/cancel#/.test(m.text))?.text.match(/(\/recover\/cancel#\S+)/)?.[1];
    assert.ok(cancel);
    await page.goto(`${ORIGIN}${cancel}`);
    await page.getByRole("heading", { name: "Cancel this recovery?" }).waitFor();
    assert.ok(!page.url().includes("#"), "the cancel code isn't left in the address bar");
    await page.getByRole("button", { name: "Cancel the recovery" }).click();
    await page.getByRole("heading", { name: "Recovery cancelled" }).waitFor();
    assert.equal((await store.byEmail(ME))?.recovery, null);
  });

  await step("a phone at 320 px: no sideways scroll on sign-up or the dashboard", async () => {
    const phone = await browser.newContext({ viewport: { width: 320, height: 640 }, deviceScaleFactor: SHOTS ? 2 : 1 });
    const p = await phone.newPage();
    p.on("pageerror", (e) => problems.push(`phone: ${e.message}`));
    await p.goto(`${ORIGIN}/signup`);
    await p.getByRole("heading", { name: "Create your Recievr account" }).waitFor();
    await noSideScroll(p, "sign-up");
    await shot(p, "13-phone-signup");
    // signed in on the phone through the same cookie
    const cookies = await ctx.cookies();
    await page.goto(`${ORIGIN}/signin`);
    await page.getByLabel("Password", { exact: true }).fill(PASS);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("heading", { name: "Home" }).waitFor({ state: "attached" });
    await phone.addCookies((await ctx.cookies()).length ? await ctx.cookies() : cookies);
    await p.goto(`${ORIGIN}/`);
    await p.getByRole("heading", { name: "Home" }).waitFor({ state: "attached" });
    await noSideScroll(p, "dashboard");
    // Every amount on one line, whole.
    for (const box of await p.locator(".pay-sum:visible").all()) {
      const b = await box.boundingBox();
      assert.ok(b && b.height < 30, `an amount wraps: ${await box.innerText()}`);
    }
    await shot(p, "14-phone-dashboard");
    await p.locator(".tabbar").getByRole("button", { name: "More" }).click();
    await shot(p, "15-phone-more");
    await p.getByRole("button", { name: "Close" }).click();
    await p.emulateMedia({ colorScheme: "dark" });
    await shot(p, "16-phone-dark");
    for (const [at, name] of [["payments", "Payments"], ["payouts", "Payouts"], ["projects", "Projects"], ["security", "Security"], ["team", "Team"]] as const) {
      await p.goto(`${ORIGIN}/#/${at}`);
      await p.getByRole("heading", { name, level: 1 }).waitFor();
      await p.waitForTimeout(250);
      await noSideScroll(p, name);
      await shot(p, `17-dark-${at}`);
    }
    await p.goto(`${ORIGIN}/#/`);
    await p.getByRole("button", { name: /^Needs you: 1$/ }).click();
    await p.getByRole("dialog", { name: "Needs you" }).getByText("Add a second passkey").waitFor();
    await p.keyboard.press("Escape");
    await p.getByRole("dialog").waitFor({ state: "detached" });
    await phone.close();
  });

  await step("moving around: a payment opens from its row and goes back to it, sheets hold the keyboard, and less motion means none", async () => {
    const phone = await browser.newContext({ viewport: { width: 390, height: 560 }, hasTouch: true, isMobile: true, storageState: await ctx.storageState() });
    const p = await phone.newPage();
    p.on("pageerror", (e) => problems.push(`moving: ${e.message}`));
    const names = () =>
      p.evaluate(() => [...new Set(document.getAnimations().flatMap((a) => (a.effect as KeyframeEffect | null)?.pseudoElement?.match(/^::view-transition-(?:group|new)\((.+)\)/)?.[1] ?? []))]);
    /** Everything that moved after a tap, by name, sampled while it happens. */
    const moved = async (tap: () => Promise<void>) => {
      const seen = new Set<string>();
      await tap();
      for (let i = 0; i < 12; i++) for (const n of (await names(), await p.waitForTimeout(15), await names())) seen.add(n);
      return seen;
    };
    await p.goto(`${ORIGIN}/#/payments`);
    const row = p.locator(".pay").nth(4);
    await row.waitFor();
    await p.waitForLoadState("networkidle");
    await row.evaluate((e) => e.scrollIntoView({ block: "center" }));
    const at = await p.evaluate(() => scrollY);
    assert.ok(at > 60, "the list is long enough to scroll");
    const what = await row.locator(".pay-ref").innerText();

    const going = await moved(() => row.tap());
    await p.getByText(`For ${what}`).waitFor();
    assert.ok(going.has("thing"), `the row grows into its page: ${[...going].join(", ")}`);
    assert.equal(await p.evaluate(() => scrollY), 0, "a new page starts at its top");
    const back = await moved(() => p.getByRole("link", { name: "‹ Payments" }).tap());
    await row.waitFor();
    assert.ok(back.has("thing"), "and shrinks back to its row");
    assert.ok(Math.abs((await p.evaluate(() => scrollY)) - at) < 4, "back where they were in the list");
    await p.goForward();
    await p.getByText(`For ${what}`).waitFor();

    // Faster than any animation: the last tap is where they end up, and nothing breaks.
    const bar = p.locator(".tabbar");
    for (const n of ["Payouts", "Projects", "Home", "Payments"]) await bar.getByRole("link", { name: n }).tap();
    await p.getByRole("heading", { name: "Payments", level: 1 }).waitFor();
    await p.waitForTimeout(600);
    assert.equal(await p.evaluate(() => document.documentElement.dataset.move), undefined, "nothing left half way");
    assert.equal(await bar.locator(".on").count(), 1);

    // A sheet: the keyboard stays in it, and comes back to the button that opened it.
    const more = bar.getByRole("button", { name: "More" });
    await more.focus();
    await p.keyboard.press("Enter");
    const sheet = p.getByRole("dialog");
    await sheet.waitFor();
    for (let i = 0; i < 14; i++) {
      await p.keyboard.press("Tab");
      assert.ok(await p.evaluate(() => !!document.activeElement?.closest('[role="dialog"]')), "Tab stays in the sheet");
    }
    await p.keyboard.press("Escape");
    await sheet.waitFor({ state: "detached" });
    assert.equal(await more.evaluate((e) => e === document.activeElement), true, "focus returns to the button");
    // Pulled down by its top, as its handle says.
    await more.tap();
    await sheet.waitFor();
    await p.waitForTimeout(350);
    const box = (await sheet.boundingBox())!;
    const cdp = await phone.newCDPSession(p);
    const touch = (type: string, y: number) => cdp.send("Input.dispatchTouchEvent", { type: type as "touchStart", touchPoints: type === "touchEnd" ? [] : [{ x: 120, y }] });
    await touch("touchStart", box.y + 20);
    for (let y = 30; y <= 200; y += 34) await touch("touchMove", box.y + y);
    await touch("touchEnd", 0);
    await sheet.waitFor({ state: "detached" });
    assert.equal(await p.evaluate(() => document.documentElement.style.overflow), "", "the page scrolls again");

    await p.emulateMedia({ reducedMotion: "reduce" });
    const quiet = await moved(() => bar.getByRole("link", { name: "Projects" }).tap());
    await p.getByRole("heading", { name: "Projects", level: 1 }).waitFor();
    assert.equal(quiet.size, 0, "no movement for someone who asked for none");
    await phone.close();
  });

  await step("live dashboard: sign-up and a live project at once with no account limits; details optional; limits only if an owner sets them", async () => {
    await page.goto(`${LIVE}/signup?email=${encodeURIComponent(ME)}`);
    await page.getByRole("heading", { name: "Create your Recievr account" }).waitFor();
    await page.getByLabel("Password", { exact: true }).fill(PASS);
    await page.getByLabel("Business name").fill("Northwind Audio");
    await page.getByRole("button", { name: "Create account" }).click();
    await page.getByRole("heading", { name: "Check your inbox" }).waitFor();
    await page.getByLabel("Code").fill(codeFor(ME));
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("heading", { name: "Save your recovery codes" }).waitFor();
    await page.getByLabel(/saved these somewhere safe/).check();
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("button", { name: "Skip for now" }).click();
    // a new live business lands on Home with its first steps, and can make a live project at once
    await page.getByRole("heading", { name: "Home" }).waitFor({ state: "attached" });
    await page.getByRole("heading", { name: "Get started" }).waitFor();
    assert.equal(await page.getByRole("switch", { name: "Test mode" }).isChecked(), false);
    await shot(page, "9a-live-home");
    await page.getByRole("link", { name: "Start", exact: true }).click();
    const d = page.getByRole("dialog");
    await d.getByText("Online store").click();
    await d.getByRole("button", { name: "Continue" }).click();
    await d.getByLabel("Name").fill("Northwind");
    await d.getByLabel("Website").fill("northwind.example");
    await d.getByRole("button", { name: "Continue" }).click();
    // A wallet address is all a live project needs: no extended public key anywhere, nothing to choose.
    await d.getByLabel("Your wallet address").fill(ADDR);
    assert.equal(await d.getByText(/extended public key|xpub/i).count(), 0, "no xpub field");
    assert.equal(await d.getByRole("checkbox").count(), 0, "no option to switch one on");
    await shot(page, "9d-live-paid");
    await d.getByRole("button", { name: "Continue" }).click();
    await d.getByRole("button", { name: "Create project" }).click();
    await confirmByEmail(page, ME);
    await page.getByRole("heading", { name: "Northwind is ready" }).waitFor();
    assert.match((await page.locator(".secret-v").first().textContent()) ?? "", /^rcsk_live_/);
    const single = (await lh.engine.merchants()).find((m) => m.name === "Northwind");
    assert.ok(single, "the live project exists");
    assert.equal(single.settlement.address.toLowerCase(), ADDR.toLowerCase(), "payouts go to the one address given");
    assert.equal(single.settlementXpub, undefined, "a single payout address, no xpub");
    await page.getByRole("button", { name: "I've saved them" }).click();
    await page.locator(".shop-state", { hasText: "Live" }).first().waitFor();
    await shot(page, "9e-live-projects");
    // no account limits: nothing to count down, nothing to ask for, and the details are optional
    assert.equal(await page.getByText("Raise your limits").count(), 0);
    await side("Business");
    await page.getByText("You can take live payments now.").waitFor();
    await page.getByRole("heading", { name: "Your business details" }).waitFor();
    assert.equal(await page.getByRole("heading", { name: "Limits" }).count(), 0, "no limits panel");
    assert.equal(await page.getByRole("button", { name: "Ask for higher limits" }).count(), 0);
    await page.getByLabel("Legal business name").fill("Northwind Audio Ltd");
    await page.getByLabel("Country").selectOption("GB");
    await page.getByLabel("Website").fill("northwind.example");
    await page.getByLabel("What you sell").fill("Headphones and speakers, shipped in the UK");
    await page.getByLabel("Payments you expect").selectOption("10k-100k");
    await page.getByLabel("Your role").fill("Founder");
    await shot(page, "9b-live-business");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await confirmByEmail(page, ME);
    await page.getByText(/We have your details/).waitFor();
    await page.getByText(/You keep taking payments while we look/).waitFor();
    await shot(page, "9c-live-waiting");
    // a Recievr owner approves (the owner dashboard's button calls this): verified, and still no limits
    const org = (await liveAccounts.reviews())[0]?.org.id as string;
    const decided = await liveAccounts.decide(org, true, null, "owner@recievr.example", "127.0.0.1");
    assert.ok(!("refused" in decided));
    await page.reload();
    await side("Business");
    await page.getByText("Your business is verified").waitFor();
    assert.equal(await page.getByRole("heading", { name: "Limits" }).count(), 0, "approving adds no limits");
    // an owner of Recievr wants a closer look and caps the business (the owner dashboard's level, then its sync)
    const capped = await liveAccounts.setLevel(org, "basic", {}, "owner@recievr.example", "127.0.0.1");
    assert.ok("org" in capped);
    await lh.engine.setBusinessLimits(capped.org.projects, { perCheckoutCents: capped.org.level!.perCheckoutCents, monthlyCents: capped.org.level!.monthlyCents });
    await page.reload();
    await side("Business");
    await page.getByText("$0 of $5,000, $5,000 left").waitFor();
    await page.getByRole("button", { name: "Ask for higher limits" }).click();
    await page.getByLabel("Expected a month, in dollars").fill("20,000");
    await page.getByLabel("What you sell and who buys it").fill("Studio headphones, sold to shops in Europe.");
    await page.getByRole("button", { name: "Send request" }).click();
    await confirmByEmail(page, ME);
    await page.getByText(/You asked for \$20,000 a month/).waitFor();
    await shot(page, "9b2-live-limits");
    // Locally both dashboards are "localhost", so they share one cookie jar and the live sign-in replaced the
    // test one. In production they are different names with __Host- cookies, each with its own session.
    await page.goto(`${ORIGIN}/signin`);
    await page.getByLabel("Email").fill(ME);
    await page.getByLabel("Password", { exact: true }).fill(PASS);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("heading", { name: "Home" }).waitFor({ state: "attached" });
  });

  await step("test mode: a switch inside the live dashboard, test projects only, no separate sign-in", async () => {
    await page.goto(`${LIVE}/signin`);
    await page.getByLabel("Email").fill(ME);
    await page.getByLabel("Password", { exact: true }).fill(PASS);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    // no passkey on this live account yet: the emailed code is the second step
    await page.getByRole("heading", { name: "Check your inbox" }).waitFor();
    await page.getByLabel("Code from the email").fill(codeFor(ME));
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByRole("switch", { name: "Test mode" }).click();
    await page.getByText("No real money.").waitFor();
    await page.getByRole("heading", { name: "Projects" }).waitFor();
    assert.equal(await page.getByRole("switch", { name: "Test mode" }).isChecked(), true);
    assert.equal(await page.locator(".side").getByRole("link", { name: "Security" }).count(), 0, "security stays on live");
    assert.equal(await page.locator(".side").getByRole("link", { name: "Team" }).count(), 0, "team stays on live");
    // the test project made earlier is here, through the same account
    await page.getByText("Northwind").first().waitFor();
    await shot(page, "13b-test-mode");
    await page.getByRole("button", { name: "Back to live" }).click();
    assert.equal(await page.getByRole("switch", { name: "Test mode" }).isChecked(), false);
    // back on the test dashboard for the steps that follow
    await page.goto(`${ORIGIN}/signin`);
    await page.getByLabel("Email").fill(ME);
    await page.getByLabel("Password", { exact: true }).fill(PASS);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("heading", { name: "Home" }).waitFor({ state: "attached" });
  });

  await step("after repeated failures the browser proves its work, then signs in as usual", async () => {
    let asked = 0;
    const bodies: Promise<unknown>[] = [];
    const seen = (r: { status(): number; json(): Promise<unknown> }) => {
      if (r.status() !== 428) return;
      asked++;
      bodies.push(r.json().catch(() => ({})));
    };
    page.on("response", seen);
    for (let i = 0; i < 3; i++) shield.failed("127.0.0.1");
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await page.getByRole("heading", { name: "Sign in" }).waitFor();
    const started = Date.now();
    await page.getByLabel("Password", { exact: true }).fill(PASS);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("heading", { name: "Home" }).waitFor({ state: "attached" });
    page.off("response", seen);
    assert.ok(asked >= 1, "the shield asked for work");
    const bits = Math.max(...(await Promise.all(bodies)).map((b) => Number((b as { error?: { bits?: number } }).error?.bits ?? 0)));
    assert.ok(bits >= 16, `work was at least 16 bits, got ${bits}`);
    console.log(`     work at ${bits} bits plus sign-in took ${Date.now() - started} ms`);
    assert.equal(shield.owed("127.0.0.1", true), 0, "a successful sign-in forgives the failures");
  });

  await step("sign-in without a passkey: password, then the emailed code; an authenticator app added from Security", async () => {
    const PW = "pia@northwind.example";
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await page.goto(`${ORIGIN}/signup?email=${encodeURIComponent(PW)}`);
    await page.getByLabel("Business name").fill("Pia Prints");
    await page.getByLabel("Password", { exact: true }).fill("amber kettle orchard 31");
    await page.getByRole("button", { name: "Create account" }).click();
    await page.getByLabel("Code").fill(codeFor(PW));
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("heading", { name: "Save your recovery codes" }).waitFor();
    await page.getByLabel(/saved these somewhere safe/).check();
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("button", { name: "Skip for now" }).click();
    await page.getByText("Add extra protection (recommended)").waitFor();
    await shot(page, "12c-dashboard-recommend");

    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await page.getByRole("heading", { name: "Sign in" }).waitFor();
    await page.getByLabel("Email").fill(PW);
    await page.getByLabel("Password", { exact: true }).fill("amber kettle orchard 31");
    await shot(page, "12d-signin");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("heading", { name: "Check your inbox" }).waitFor();
    await page.getByLabel("Code from the email").fill(codeFor(PW));
    await shot(page, "12e-signin-code");
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByRole("heading", { name: "Home" }).waitFor({ state: "attached" });

    await side("Security");
    await page.getByRole("button", { name: "Set up an authenticator app" }).click();
    await page.getByRole("dialog").getByText(/We emailed a code/).waitFor();
    await page.getByRole("dialog").getByLabel("Code").fill(codeFor(PW));
    await page.getByRole("dialog").getByRole("button", { name: "Confirm" }).click();
    await page.locator(".qr").waitFor();
    await shot(page, "12f-authenticator");
    const secret = (await page.locator(".secret-v").first().textContent())!.trim();
    await page.getByLabel("Code from the app").fill(totp(unbase32(secret), Math.floor(Date.now() / 30_000)));
    await page.getByRole("button", { name: "Turn on" }).click();
    await page.getByRole("button", { name: "Turn off" }).waitFor();
    assert.ok((await store.byEmail(PW))?.totp, "saved on the account");
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await page.getByRole("heading", { name: "Sign in" }).waitFor();
    await page.getByLabel("Email").fill(ME);
    await page.getByLabel("Password", { exact: true }).fill(PASS);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("heading", { name: "Home" }).waitFor({ state: "attached" });
  });

  await step("pages carry a strict content policy; unknown paths and the API without the header are refused", async () => {
    const r = await fetch(`${ORIGIN}/signin`);
    assert.match(r.headers.get("content-security-policy") ?? "", /script-src 'self'/);
    assert.equal((await fetch(`${ORIGIN}/wp-admin`)).status, 404);
    assert.equal((await fetch(`${ORIGIN}/app/api/logout-everywhere`, { method: "POST" })).status, 403);
  });

  assert.deepEqual(problems, []);
  const u = usability();
  assert.equal(u.problems.length, 0, `usability, ${u.problems.length} found:\n  ${u.problems.join("\n  ")}`);
  console.log(`ok   ${u.screens} screens usable at four widths, light and dark`);
  console.log(`\n${passed} checks passed`);
} catch (e) {
  console.error(problems.join("\n"));
  throw e;
} finally {
  await browser.close();
  await app.close();
  await liveApp.close();
  await h.app.close();
}
