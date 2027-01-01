/**
 * Whole journeys on a phone, across the dashboard and the real checkout together: someone with no website opens a shop,
 * a buyer pays, leaves and comes back, things go wrong, money goes back. Run: pnpm --filter @recievr/app e2e
 */
import { usability, usable } from "../../../brand/test/usable.mjs";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { AesGcmSealer } from "@recievr/engine";
import { chromium, type Page } from "playwright";
import { PHOTO } from "../../../packages/recievr-engine/test/pictures.js";
import { Accounts, AccountStore } from "../../../services/recievr-api/src/accounts.ts";
import { buildAppServer } from "../../../services/recievr-api/src/app-server.ts";
import { pgliteClient } from "../../../services/recievr-api/src/runtime.ts";
import { harness } from "../../../services/recievr-api/test/harness.ts";

const DASH = "http://localhost:5394";
const PAY = "http://localhost:5395";
const ADDR = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
const ME = "ngozi@bags.example";
const h = await harness({ sandbox: true, origin: PAY, siteUrl: "https://recievr.example", checkoutDist: new URL("../../recievr-checkout/dist", import.meta.url).pathname });
await h.app.listen({ port: 5395, host: "127.0.0.1" });
const store = new AccountStore(pgliteClient(new PGlite()), new AesGcmSealer([["k1", Buffer.alloc(32, 7)]]), "journey-pepper-".repeat(3));
await store.migrate();
const inbox: { to: string[]; subject: string }[] = [];
const accounts = new Accounts(store, { origin: DASH, rpID: "localhost", rpName: "Recievr" }, { send: async (to, subject) => void inbox.push({ to, subject }) });
const dash = buildAppServer({ engine: h.engine, payouts: h.payouts, accounts, publicUrl: PAY, dist: new URL("../dist", import.meta.url).pathname });
await dash.listen({ port: 5394, host: "127.0.0.1" });
const code = () => [...inbox].reverse().find((m) => /code is \d{6}/.test(m.subject))?.subject.match(/\d{6}/)?.[0] ?? "";

const browser = await chromium.launch();
const problems: string[] = [];
const phone = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
const open = async (who: string, opts: object = phone): Promise<Page> => {
  const p = await (await browser.newContext(opts)).newPage();
  p.setDefaultTimeout(15_000);
  p.on("console", (m) => m.type() === "error" && !/status of (400|401|404)|ERR_INTERNET_DISCONNECTED/.test(m.text()) && problems.push(`${who}: ${m.text()}`));
  p.on("pageerror", (e) => problems.push(`${who}: ${e.message}`));
  p.on("dialog", (d) => void d.accept());
  return p;
};
const fits = async (p: Page, where: string) => {
  await usable(p, where);
  const was = p.viewportSize()!;
  await p.setViewportSize({ width: 320, height: 700 });
  const w = await p.evaluate(() => document.documentElement.scrollWidth);
  assert.ok(w <= 320, `${where} is ${w}px wide on a 320px phone`);
  await p.setViewportSize(was);
};
let passed = 0;
let now: Page | null = null;
const step = async (name: string, fn: () => Promise<void>) => {
  try {
    await fn();
  } catch (e) {
    if (now) console.error(`page at failure: ${now.url()}\n${(await now.locator("body").innerText().catch(() => "")).slice(0, 900)}`);
    throw e;
  }
  passed++;
  console.log(`ok   ${name}`);
};
const confirm = async (p: Page) => {
  const c = p.getByRole("dialog", { name: "Confirm it's you" });
  await c.getByText(/We emailed a code/).waitFor();
  await c.getByLabel("Code").fill(code());
  await c.getByRole("button", { name: "Confirm" }).click();
};

try {
  const s = await open("seller");
  const y = await open("buyer");
  now = s;
  await step("sign up on a phone; the first steps say nothing about servers or keys", async () => {
    await s.goto(`${DASH}/signup`);
    await s.getByLabel("Work email").fill(ME);
    await s.getByLabel("Password", { exact: true }).fill("harbour lantern bags 8");
    await s.getByLabel("Business name").fill("Ngozi Bags");
    await s.getByRole("button", { name: "Create account" }).click();
    await s.getByRole("heading", { name: "Check your inbox" }).waitFor();
    await s.getByLabel("Code").fill(code());
    await s.getByRole("button", { name: "Continue" }).click();
    await s.getByLabel(/saved these somewhere safe/).check();
    await s.getByRole("button", { name: "Continue" }).click();
    await s.getByRole("button", { name: "Skip for now" }).click();
    await s.getByRole("heading", { name: "Get started" }).waitFor();
    assert.doesNotMatch(await s.locator("main").innerText(), /server|webhook|secret key|your keys/i);
    await fits(s, "home");
  });

  await step("open a shop: a wrong wallet address is caught on the spot, not after confirming", async () => {
    await s.locator(".start").getByRole("link", { name: "Start" }).click();
    const d = s.getByRole("dialog");
    assert.equal(await d.getByText("Your server").count(), 0);
    await d.getByText("Sell from a link", { exact: true }).click();
    await d.getByRole("button", { name: "Continue" }).click();
    await d.getByLabel("Your shop's name").fill("Ngozi Bags");
    await d.getByRole("button", { name: "Continue" }).click();
    await d.getByLabel("Your wallet address").fill("my wallet");
    await d.getByRole("button", { name: "Continue" }).click();
    await d.getByText("That isn't a Base address. Copy it again from your wallet.").waitFor();
    await d.getByLabel("Your wallet address").fill(ADDR);
    await d.getByRole("button", { name: "Continue" }).click();
    await d.getByRole("button", { name: "Create project" }).click();
    await confirm(s);
    await s.getByRole("heading", { name: "Make your first sale page" }).waitFor();
  });

  await step("make a sale page: the button opens the form ready for one, and the link is offered at once", async () => {
    await s.getByRole("link", { name: "Make a sale page" }).click();
    await s.getByLabel("What they're paying for").fill("Leather tote bag");
    await s.getByLabel("Amount, dollars", { exact: true }).fill("120");
    assert.ok(await s.getByRole("checkbox", { name: /Make it a sale page/ }).isChecked());
    await s.getByLabel("Photos", { exact: true }).setInputFiles({ name: "bag.jpg", mimeType: "image/jpeg", buffer: Buffer.from(PHOTO, "base64") });
    await s.getByRole("img", { name: "Photo 1" }).waitFor();
    await s.getByRole("button", { name: "Make sale page" }).click();
    await s.getByRole("button", { name: "Copy the link" }).waitFor();
    await fits(s, "links");
  });
  const m = (await h.engine.merchants())[0]!;
  const key = await h.engine.rotateApiKey(m.id);
  const simulate = async (id: string, outcome: string) => {
    const r = await h.app.inject({ method: "POST", url: `/v1/test/sessions/${id}/simulate`, headers: { authorization: `Bearer ${key}` }, payload: { outcome } });
    assert.equal(r.statusCode, 200, r.body);
    await h.engine.tick();
  };
  const checkout = async (reference: string, cents = 4_200) => {
    const r = await h.app.inject({ method: "POST", url: "/v1/sessions", headers: { authorization: `Bearer ${key}`, "idempotency-key": `journey-${reference}` }, payload: { amount_cents: cents, reference } });
    return r.json() as { id: string; checkout_url: string };
  };
  const pick = async (p: Page) => {
    await p.getByRole("button", { name: /^USDC/ }).first().click();
    await p.getByText("Copy address").waitFor();
  };
  const sid = () => new URL(y.url()).searchParams.get("session") as string;

  now = y;
  await step("a buyer pays from the same phone: the wallet button is there, and a reload keeps the same address", async () => {
    await y.goto(`${PAY}/l/${(await h.engine.links(m.id))[0]!.id}`);
    const mark = await y.locator(".mark").evaluate((e) => ({ display: getComputedStyle(e).display, color: getComputedStyle(e).color, on: getComputedStyle(e).backgroundColor }));
    assert.deepEqual(mark, { display: "grid", color: "rgb(11, 13, 20)", on: "rgb(212, 243, 106)" }, "the shop's initial is centred and readable");
    await y.getByLabel("Your name").fill("Ada Obi");
    await y.getByLabel("Phone or email").fill("+234 803 000 0000");
    await y.getByLabel("Delivery address").fill("12 Marina Road, Lagos");
    await y.getByRole("button", { name: "Pay $120" }).click();
    await y.waitForURL(/session=/);
    await pick(y);
    assert.match((await y.getByRole("link", { name: "Open my wallet app" }).getAttribute("href")) ?? "", /^ethereum:/);
    const address = (await h.store.getSession(sid()))!.value.quote!.depositAddress as string;
    await fits(y, "checkout");
    await y.reload();
    await y.getByText("Copy address").waitFor();
    assert.equal(((await y.locator("main").innerText()).replace(/\s/g, "")).includes(address), true, "the same address, not a new start");
  });

  await step("paid while the page was gone: coming back shows the receipt and never asks for money again", async () => {
    const at = y.url();
    const id = sid();
    await y.goto("about:blank");
    await simulate(id, "paid");
    await y.goto(at);
    await y.getByText("Payment complete").waitFor();
    await y.reload();
    await y.getByText("Payment complete").waitFor();
    assert.equal(await y.getByText("Pay with", { exact: true }).count(), 0);
    const paidAt = (await h.engine.getSession(key, id)).history.find((x) => x.event === "payment_confirmed")!.at.getTime();
    const shown = await h.app.inject({ url: "/v1/checkout/status", headers: { "x-checkout-token": (await y.evaluate(() => Object.values(sessionStorage).find((v) => String(v).startsWith("cs_")))) as string } });
    assert.equal((shown.json() as { progress: { paidAt: number } }).progress.paidAt, paidAt, "when it was paid, not when it was looked at");
  });

  await step("short, held and expired payments each say what to do, before and after a reload", async () => {
    for (const [outcome, says] of [["underpaid", "This payment is short"], ["held", "Your payment is being checked"], ["expired", "This checkout has expired"]] as const) {
      const c = await checkout(outcome);
      const p = await open(outcome);
      now = p;
      await p.goto(c.checkout_url);
      await p.getByRole("button", { name: /^USDC/ }).first().waitFor();
      if (outcome !== "expired") await pick(p);
      await simulate(c.id, outcome);
      if (outcome !== "expired") await p.getByText(says).waitFor();
      await p.reload();
      await p.getByText(says).waitFor();
      await fits(p, outcome);
      await p.context().close();
    }
  });

  await step("no connection: plain words, no browser errors shown", async () => {
    const p = await open("offline");
    now = p;
    await p.goto((await checkout("offline")).checkout_url);
    await p.getByRole("button", { name: /^USDC/ }).first().waitFor();
    await p.context().setOffline(true);
    await p.getByRole("button", { name: /^USDC/ }).first().click();
    await p.getByText("Can't reach us right now. Check your connection and try again.").first().waitFor();
    assert.equal(await p.getByText("Failed to fetch").count(), 0);
    await p.context().close();
  });

  now = s;
  await step("the seller finds the order: where to deliver comes first, with nothing about servers", async () => {
    await s.goto(`${DASH}/#/payments`);
    await s.getByRole("link", { name: "Leather tote bag" }).click();
    await s.getByRole("heading", { name: "Deliver to" }).waitFor();
    const heads = await s.locator("main h2").allInnerTexts();
    assert.equal(heads[0], "Deliver to");
    assert.equal(heads.includes("Updates sent to your server"), false);
    await s.getByText("12 Marina Road, Lagos").waitFor();
    await fits(s, "payment");
  });

  await step("a refund: too much is explained, and the customer's wrong address is caught", async () => {
    await s.getByLabel("Amount, dollars").fill("500");
    await s.getByText("That's more than the $120.00 left to refund.").waitFor();
    await s.getByLabel("Amount, dollars").fill("20");
    await s.getByRole("button", { name: "Make a refund link" }).click();
    await s.getByText("Waiting for the customer's address").or(s.getByRole("dialog", { name: "Confirm it's you" })).first().waitFor();
    if (await s.getByRole("dialog", { name: "Confirm it's you" }).count()) await confirm(s);
    const link = await s.locator(".refund .mono", { hasText: "/r/" }).innerText();
    now = y;
    await y.goto(link);
    await y.getByLabel(/^Your Base address/).fill("0x123");
    await y.getByLabel("Paste it again").fill("0x123");
    await y.getByRole("button", { name: "Send my address" }).click();
    await y.getByText(/That isn't a Base address/).waitFor();
    for (const l of [/^Your Base address/, "Paste it again"]) await y.getByLabel(l).fill("0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC");
    await y.getByRole("button", { name: "Send my address" }).click();
    await y.getByRole("heading", { name: "Thanks" }).waitFor();
  });

  await step("an invoice with a deposit, paid by a client in Spanish using only the keyboard", async () => {
    now = s;
    await s.goto(`${DASH}/#/projects/${m.id}/links`);
    await s.getByRole("button", { name: "New link" }).click();
    await s.getByText("Invoice", { exact: true }).click();
    await s.getByLabel("What it's for").fill("Wedding order");
    await s.getByLabel("Amount, dollars", { exact: true }).fill("500");
    await s.getByRole("checkbox", { name: /Take it in parts/ }).check();
    await s.getByLabel("Part 1 amount, dollars").fill("200");
    await s.getByRole("button", { name: "Make invoice" }).click();
    await s.getByText("Wedding order").first().waitFor();
    await s.getByRole("button", { name: "Copy the link" }).waitFor();
    const l = (await h.engine.links(m.id)).find((x) => x.label === "Wedding order")!;
    const p = await open("client", { viewport: { width: 1280, height: 800 }, locale: "es-MX" });
    now = p;
    await p.goto(`${PAY}/l/${l.id}`);
    await p.getByText("$200.00").first().waitFor();
    const focused = () => p.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? "");
    for (let i = 0; i < 12 && !/^USDC/.test(await focused()); i++) await p.keyboard.press("Tab");
    assert.match(await focused(), /^USDC/, "the first coin can be reached with the keyboard");
    await p.keyboard.press("Enter");
    await p.getByText("Copiar dirección").waitFor();
    assert.equal(await p.getByRole("link", { name: "Abrir mi billetera" }).count(), 0, "a laptop scans the code instead");
    await p.context().close();
  });

  await step("a sale at the till, then statements and customers, all within a small phone", async () => {
    now = s;
    await s.goto(`${DASH}/#/projects/${m.id}/till`);
    for (const k of ["1", "5", "0", "0"]) await s.locator(".till-keys").getByRole("button", { name: k, exact: true }).click();
    await s.getByRole("button", { name: "Charge $15.00" }).click();
    await s.getByRole("heading", { name: "Scan to pay" }).waitFor();
    await simulate((await h.engine.recentSessions(m.id, 1))[0]!.id, "paid");
    await s.getByText("Thank you!").waitFor();
    for (const [at, title] of [["payouts", "Payouts"], ["customers", "Customers"], ["team", "Team"], ["business", "Business"], ["security", "Security"]] as const) {
      await s.goto(`${DASH}/#/${at}`);
      await s.getByRole("heading", { name: title, level: 1 }).waitFor();
      await fits(s, at);
      const tab = await s.locator(".tabbar .on").boundingBox();
      if (title === "Team") {
        await s.locator(".tabbar").getByRole("button", { name: "More" }).click();
        await s.getByRole("link", { name: "Customers" }).last().click();
        await s.getByRole("heading", { name: "Customers", level: 1 }).waitFor();
        assert.equal(await s.getByRole("dialog").count(), 0, "the menu closes itself");
      }
      assert.ok(tab && tab.x >= 0 && tab.x + tab.width <= 390, `${title} is in sight in the bar`);
      assert.equal(await s.getByText("Add extra protection (recommended)").count(), 0, "only on Home");
    }
  });

  assert.deepEqual(problems, []);
  const u = usability();
  assert.equal(u.problems.length, 0, `usability, ${u.problems.length} found:\n  ${u.problems.join("\n  ")}`);
  console.log(`ok   ${u.screens} screens usable at four widths, light and dark`);
  console.log(`ok   no errors anywhere\n\n${passed + 1} passed, 0 failed`);
} catch (e) {
  console.error("FAILED:", e instanceof Error ? e.message : e, "\n", problems);
  process.exitCode = 1;
} finally {
  await browser.close();
  process.exit(process.exitCode ?? 0);
}
