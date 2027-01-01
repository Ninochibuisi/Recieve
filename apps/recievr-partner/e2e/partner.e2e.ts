/**
 * A payment partner's whole day on a phone, against the real server and the real contract on a local chain. Their wallet
 * is a stand-in that sends to that chain. Run: pnpm --filter @recievr/partner e2e
 */
import { usability, usable } from "../../../brand/test/usable.mjs";
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { VERIFIED_TOKENS } from "@recievr/core";
import { LocalPartners, Mailbox, SqlLocalStore } from "@recievr/local";
import { chromium } from "playwright";
import { $, town } from "../../../packages/recievr-local/test/town.ts";
import { LocalService } from "../../../services/recievr-api/src/local.ts";
import { pgliteClient } from "../../../services/recievr-api/src/runtime.ts";
import { harness } from "../../../services/recievr-api/test/harness.ts";

const APP = "http://localhost:5396";
const API = "http://localhost:5397";
const WALLET = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
const SHOP = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const USDC = VERIFIED_TOKENS.find((t) => t.chain === "ethereum" && t.symbol === "USDC")!.address;
const SHOTS = process.env.SHOTS ?? "";

const store = new SqlLocalStore(pgliteClient(new PGlite()));
await store.migrate();
let box: Mailbox;
const t = await town({ store, dollarAt: USDC, partners: { reserve: (p, a) => box.reserve(p, a), received: (p, a) => box.received(p, a) } });
const tickClock = () => t.c.setTime(Math.floor(Date.now() / 1000));
tickClock();
setInterval(tickClock, 250).unref();
box = new Mailbox(store, t.now);
const partners = new LocalPartners({ store, countries: { BR: t.here }, funds: t.fundsOf, pepper: "p".repeat(40), now: t.now });
let service!: LocalService;
const h = await harness({
  local: {
    at: { chain: "ethereum", address: t.contract, token: USDC },
    held: (id) => LocalService.held(store, id),
    service: (engine) => (service = new LocalService({ engine, desk: t.desk, store, people: { start: async () => ({ url: "https://id.example" }), state: async () => "yes", find: async (id) => ({ id, name: "Maria da Silva Souza" }) }, checkoutUrl: (s) => s, bankFeeds: {}, partners, partnerOrigin: APP, funds: t.fundsOf, market: async () => t.net.market, countries: { BR: t.here }, decimals: 6, now: t.now })),
  },
});
// The live server runs this every second too.
let busy = false;
setInterval(() => {
  if (busy) return;
  busy = true;
  void service.tick().catch((e) => console.error("tick", e)).finally(() => (busy = false));
}, 1_000).unref();
await h.app.listen({ port: 5397, host: "127.0.0.1" });
const m = await h.merchant("Shop", SHOP, { settlement: { chain: "ethereum", symbol: "USDC", address: SHOP } });
h.advance(25 * 3_600_000);
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".woff2": "font/woff2" };
const dist = new URL("../dist", import.meta.url).pathname;
createServer(async (req, res) => {
  const path = req.url === "/" ? "/index.html" : (req.url ?? "").split("?")[0]!;
  const body = path === "/config.json" ? JSON.stringify({ api: API, chain: "ethereum", contract: t.contract, dollar: t.usd }) : await readFile(join(dist, path)).catch(() => null);
  res.writeHead(body ? 200 : 404, { "content-type": TYPES[extname(path)] ?? "text/plain" }).end(body ?? "");
}).listen(5396).unref();

const { key } = await partners.add({ name: "Lucia Prado Lima", country: "BR", wallet: WALLET, accounts: [{ method: "pix", bank: "Banco Um", number: "lucia@example.com", holder: "Lucia Prado Lima" }] });
await t.mint(WALLET, 5_000);

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
const sent: string[] = [];
await ctx.exposeFunction("chainSend", async (from: string, to: string, data: string) => {
  const r = await t.c.raw(from, to, data as `0x${string}`);
  sent.push(data.slice(0, 10));
  return r.ok;
});
// Plain script text: the test runner rewrites functions in a way a page can't run.
await ctx.addInitScript({
  content: `(() => {
  let ok = true;
  window.ethereum = {
    request: async ({ method, params }) => {
      if (method === "eth_requestAccounts") return [${JSON.stringify(WALLET)}];
      if (method === "eth_sendTransaction") { ok = await window.chainSend(params[0].from, params[0].to, params[0].data); return "0x" + "1".repeat(64); }
      return { status: ok ? "0x1" : "0x0" };
    },
  };
})()`,
});
const p = await ctx.newPage();
p.setDefaultTimeout(15_000);
p.on("dialog", (d) => void d.accept());
const problems: string[] = [];
p.on("console", (x) => x.type() === "error" && !/status of (401|404)/.test(x.text()) && problems.push(x.text()));
p.on("pageerror", (e) => problems.push(e.message));
const shot = async (name: string) => {
  await usable(p, name);
  const w = await (async () => (await p.setViewportSize({ width: 320, height: 700 }), p.evaluate(() => document.documentElement.scrollWidth)))();
  assert.ok(w <= 320, `${name}: ${w}px wide on a 320px phone`);
  await p.setViewportSize({ width: 390, height: 844 });
  if (SHOTS) await mkdir(SHOTS, { recursive: true }), await p.waitForTimeout(400), await p.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
};
let passed = 0;
const step = async (name: string, f: () => Promise<void>) => {
  await f();
  passed++;
  console.log(`ok   ${name}`);
};
const buyer = async (cents: number) => {
  const r = await h.app.inject({ method: "POST", url: "/v1/sessions", headers: { authorization: `Bearer ${m.api_key}`, "idempotency-key": `partner-${Math.random()}` }, payload: { amount_cents: cents, reference: "Bag" } });
  const as = { "x-checkout-token": (r.json() as { client_token: string }).client_token };
  const go = async (method: "GET" | "POST", url: string, payload?: object) => {
    const x = await h.app.inject({ method, url: `/v1/checkout/local${url}`, headers: as, ...(payload ? { payload } : {}) });
    return { code: x.statusCode, body: x.json() };
  };
  return go;
};

try {
  const password = "correct horse battery";
  await step("a wrong key is refused; the right one shows whose account customers will pay into", async () => {
    await p.goto(APP);
    await p.getByLabel("Key from Recievr").fill("rclp_nobody_x");
    await p.getByRole("button", { name: "Continue" }).click();
    await p.getByText("That key doesn't work.").waitFor();
    await p.getByLabel("Key from Recievr").fill(key);
    await p.getByRole("button", { name: "Continue" }).click();
    await p.getByRole("heading", { name: "Hello, Lucia" }).waitFor();
    await p.getByText("lucia@example.com").waitFor();
    await shot("p1-hello");
    await p.getByLabel("This is my account").check();
    await p.getByRole("button", { name: "Start" }).click();
    assert.ok((await store.allPartners()).every((x) => !x.agreedAt), "nothing starts until they accept that a transfer can be taken back");
    await p.getByLabel(/take a transfer back after a fraud report/).check();
    await p.getByLabel("Choose a password").fill(password);
    await p.getByRole("button", { name: "Start" }).click();
    await p.getByRole("heading", { name: "Lucia Prado Lima" }).waitFor();
  });

  await step("PEN: nothing on the device gives away the app key or the working key", async () => {
    const kept = await p.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
    assert.ok(kept.includes("recievr.partner") && !kept.includes(key) && !kept.includes("apiKey"));
  });

  await step("link a wallet with limits, add dollars, and set a price; too far from the market is pointed out", async () => {
    assert.ok(await p.getByRole("switch").isDisabled(), "can't go online before that");
    await p.getByRole("button", { name: "Link", exact: true }).click();
    await p.getByLabel("Dollars").waitFor();
    await p.getByLabel("Dollars").fill("1000");
    await p.getByRole("button", { name: "Add", exact: true }).click();
    await p.getByText("$1,000.00").waitFor();
    assert.equal((await t.fundsOf(WALLET)).maxOrder, $(500));
    await p.getByLabel(/Your price for \$1/).fill("6.50");
    await p.getByText(/Too far: you won't get orders/).waitFor();
    await p.getByLabel(/Your price for \$1/).fill("5.49");
    await p.getByText("+0.7% from the market").waitFor();
    await p.getByRole("button", { name: "Save" }).click();
    await p.getByText("Price saved.").waitFor();
    await shot("p2-desk");
  });

  await step("offline: an order isn't taken. Online: it's taken without touching the phone", async () => {
    const a = await buyer(2_000);
    assert.equal((await a("POST", "", { country: "BR", agreed: "99999999" })).code, 503);
    await p.getByRole("switch").click();
    await p.getByRole("switch", { name: "Online" }).waitFor();
    await p.waitForTimeout(1_500);
    const r = await a("POST", "", { country: "BR", agreed: "99999999" });
    assert.equal(r.code, 201, JSON.stringify(r.body));
    await a("GET", "");
    await p.getByText("Maria da Silva Souza").waitFor();
    await p.getByText("BRL 109.80").waitFor();
    await shot("p3-order");
    await a("POST", "/sent");
    await p.getByText("They say they've sent it").waitFor();
  });

  await step("the partner copies what the bank shows; the shop is paid and the balance drops", async () => {
    await p.getByRole("button", { name: "It arrived" }).click();
    await shot("p4-arrived");
    await p.getByLabel("Amount, BRL").fill("109.80");
    await p.getByLabel("Name it came from").fill("MARIA DA SILVA SOUZA");
    await p.getByRole("button", { name: "Confirm" }).click();
    await p.getByText("Confirmed. Thank you.").waitFor();
    assert.equal(await p.getByRole("button", { name: "It arrived" }).count(), 0, "a confirmed order is gone at once");
    for (let i = 0; i < 40 && (await t.bal(SHOP)) === 0n; i++) await p.waitForTimeout(250);
    assert.equal(await t.bal(SHOP), $(19.8));
    await p.getByText("$980.00").waitFor({ timeout: 25_000 });
  });

  await step("money from a stranger: told to send it back, and nobody is paid", async () => {
    const before = await t.bal(SHOP);
    const a = await buyer(3_000);
    const r = await a("POST", "", { country: "BR", agreed: "99999999" });
    assert.equal(r.code, 201, JSON.stringify(r.body));
    await a("GET", "");
    await p.getByText("BRL 164.70").waitFor();
    await p.getByRole("button", { name: "It arrived" }).click();
    await p.getByLabel("Amount, BRL").fill("164.70");
    await p.getByLabel("Name it came from").fill("JOSE PEREIRA LIMA");
    await p.getByRole("button", { name: "Confirm" }).click();
    await p.getByText(/Send the money back/).waitFor();
    await p.waitForTimeout(2_500);
    assert.equal(await t.bal(SHOP), before);
  });

  await step("PEN: shown inside another page, it offers nothing to press", async () => {
    const q = await ctx.newPage();
    await q.setContent(`<iframe src="${APP}" width="380" height="700"></iframe>`);
    await q.frameLocator("iframe").getByText("Open this on its own page").waitFor();
    assert.equal(await q.frameLocator("iframe").getByRole("button").count(), 0);
    await q.close();
  });

  await step("paused by us: shown, and no longer taking orders", async () => {
    const id = (await partners.list())[0]!.id;
    await partners.set(id, { status: "paused" });
    await p.getByRole("switch", { name: "Paused" }).waitFor({ timeout: 25_000 });
    assert.equal((await (await buyer(2_000))("POST", "", { country: "BR", agreed: "99999999" })).code, 503);
    await partners.set(id, { status: "active" });
  });

  await step("closed and opened again: a wrong password stays out, the right one comes back, and dollars can be withdrawn", async () => {
    await p.reload();
    await p.getByLabel("Password").fill("not the password");
    await p.getByRole("button", { name: "Open" }).click();
    await p.getByText("Wrong password.").waitFor();
    await p.getByLabel("Password").fill(password);
    await p.getByRole("button", { name: "Open" }).click();
    await p.getByLabel("Dollars").fill("100");
    const was = await t.bal(WALLET);
    await p.getByRole("button", { name: "Withdraw" }).click();
    for (let i = 0; i < 40 && (await t.bal(WALLET)) === was; i++) await p.waitForTimeout(250);
    assert.equal((await t.bal(WALLET)) - was, $(100));
  });
  assert.deepEqual(problems, []);
  const u = usability();
  assert.equal(u.problems.length, 0, `usability, ${u.problems.length} found:\n  ${u.problems.join("\n  ")}`);
  console.log(`ok   ${u.screens} screens usable at four widths, light and dark`);
  console.log(`ok   no errors anywhere\n\n${passed + 1} passed, 0 failed`);
} catch (e) {
  console.error("page:", (await p.locator("body").innerText().catch(() => "")).slice(0, 900));
  console.error("FAILED:", e instanceof Error ? e.message : e, problems, sent);
  process.exitCode = 1;
} finally {
  await browser.close();
  process.exit(process.exitCode ?? 0);
}
