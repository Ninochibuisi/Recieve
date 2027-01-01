/**
 * Browser tests for the checkout (demo mode: demo API and demo wallet).
 * Starts its own dev server. Run: pnpm --filter @recievr/checkout e2e
 *
 * Covers every customer path and the browser-side protections: wallet flow
 * with network and balance checks, address flow with copy and paste check,
 * method switching, refusals, offline, embedding, forged messages, XSS-free
 * rendering and the responsive layouts.
 */
import { usability, usable } from "../../../brand/test/usable.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chromium } from "playwright";

const PORT = 5299;
const B = `http://localhost:${PORT}`;
const server = spawn("pnpm", ["exec", "vite", "--port", String(PORT), "--strictPort"], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", detached: true });
const stop = () => {
  try {
    process.kill(-server.pid);
  } catch {
    /* already gone */
  }
};

async function waitForServer() {
  for (let i = 0; i < 80; i++) {
    try {
      if ((await fetch(B)).ok) return;
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("dev server did not start");
}

const results = [];
let shown = null;
async function step(name, fn) {
  try {
    shown = null;
    await fn();
    if (shown && !shown.isClosed()) await usable(shown, name);
    results.push(["ok", name]);
    console.log(`ok   ${name}`);
  } catch (err) {
    results.push(["FAIL", name]);
    console.log(`FAIL ${name}\n     ${String(err.message).split("\n").slice(0, 400).join("\n     ")}`);
  }
}

await waitForServer();
const browser = await chromium.launch();
const errors = [];
const newPage = async (opts = {}) => {
  const ctx = await browser.newContext({ viewport: { width: 430, height: 932 }, permissions: ["clipboard-read", "clipboard-write"], ...opts });
  const p = await ctx.newPage();
  shown = p;
  p.on("pageerror", (e) => errors.push(e.message));
  p.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  p.on("dialog", (d) => {
    errors.push(`dialog: ${d.message()}`);
    void d.dismiss();
  });
  return p;
};
const toast = (p, re) => p.locator(".toast-title", { hasText: re }).first().waitFor({ timeout: 8000 });
const open = async (p, q = "") => {
  await p.goto(`${B}/?session=sess_demo000001${q}`);
  await p.locator(".due-amount").waitFor();
};
/** Coin first, then the network, the way customers now pick. */
const pick = async (p, sym, net) => {
  await p.getByRole("button", { name: new RegExp(`^${sym},`) }).click();
  await p.getByRole("button", { name: new RegExp(`^${net}(,|$)`) }).click();
};
// To a fresh address: Tron and the other address-only networks aren't offered until Recievr receives on them,
// so these use a token on Ethereum and switch from the wallet to an address.
const pickAddress = async (p, sym, net) => {
  await pick(p, sym, net);
  await p.getByRole("button", { name: "Send to an address instead" }).click();
};
const moreCoins = async (p) => {
  await p.getByRole("button", { name: /More coins/ }).click();
  await p.locator(".coin-sheet[role]").waitFor();
};

try {
  await step("test checkouts say so; real ones don't", async () => {
    const p = await newPage();
    await open(p, "&mode=test");
    const banner = p.locator(".test-banner");
    await banner.waitFor();
    if (!/No real money moves here/.test(await banner.innerText())) throw new Error("test banner copy");
    await open(p);
    if (await p.locator(".test-banner").count()) throw new Error("banner on a real checkout");
    assert.equal(await p.locator(".local-price").count(), 0, "a dollar customer sees one price");
    await p.close();
  });

  await step("wallet: connect, both checks pass, pay, receipt", async () => {
    const p = await newPage();
    await open(p);
    await pick(p, "ETH", "Ethereum");
    await p.getByRole("button", { name: /Demo wallet/ }).click();
    await toast(p, "Demo wallet connected");
    await p.locator(".check-text", { hasText: "On Ethereum" }).waitFor();
    await p.getByText("You have 0.75 ETH").waitFor();
    await p.locator(".btn-black.btn-lg").click();
    await toast(p, "Payment sent");
    await p.locator(".ticket").waitFor({ timeout: 20000 });
    await p.getByRole("button", { name: "Copy transaction" }).click();
    await toast(p, "Transaction copied");
  });

  await step("wallet: a returning customer reconnects silently; wrong network blocks pay until switched", async () => {
    const p = await newPage();
    await open(p);
    await pick(p, "ETH", "Ethereum");
    await p.getByRole("button", { name: /Demo wallet/ }).click();
    await p.locator(".checks li:last-child.ok").waitFor();
    await open(p);
    await pick(p, "USDC", "Arbitrum");
    await p.getByText("Your wallet is on Ethereum").waitFor({ timeout: 6000 });
    assert.equal(await p.locator(".btn-black.btn-lg").isDisabled(), true);
    await p.getByRole("button", { name: "Switch to Arbitrum" }).click();
    await p.getByText("You have 2,500 USDC").waitFor();
    assert.equal(await p.locator(".btn-black.btn-lg").isEnabled(), true);
  });

  await step("wallet: not enough balance disables pay and offers a way out", async () => {
    const p = await newPage();
    await open(p);
    await moreCoins(p);
    await p.getByPlaceholder(/Search, or paste/).fill("pepe");
    await p.locator(".token").first().click();
    const net = p.locator(".net-row").first();
    if (await net.isVisible({ timeout: 1500 }).catch(() => false)) await net.click();
    await p.getByRole("button", { name: /Demo wallet/ }).click();
    const sw = p.getByRole("button", { name: /^Switch to / });
    await sw.waitFor({ timeout: 6000 });
    await sw.click();
    await p.locator(".checks li:last-child.fail").waitFor({ timeout: 6000 });
    assert.equal(await p.locator(".btn-black.btn-lg").isDisabled(), true);
    await p.getByRole("button", { name: "Pay with another token" }).click();
    await p.locator(".due-amount").waitFor();
  });

  await step("wallet: a declined connection is explained, nothing sent", async () => {
    const p = await newPage();
    await open(p, "&demo-reject");
    await pick(p, "ETH", "Ethereum");
    await p.getByRole("button", { name: /Demo wallet/ }).click();
    await p.getByText("You closed the request in your wallet").waitFor();
  });

  await step("address: QR, copy confirms itself, paste check catches a swapped address", async () => {
    const p = await newPage();
    await open(p);
    await pickAddress(p, "USDT", "Ethereum");
    await p.locator(".qr").waitFor();
    await p.getByRole("button", { name: /^Copy address/ }).click();
    await toast(p, "Address copied");
    const copied = await p.evaluate(() => navigator.clipboard.readText());
    await p.locator("#paste-check").fill(copied);
    await p.getByText("Exact match. Your clipboard is fine.").waitFor();
    await p.locator("#paste-check").fill(copied.slice(0, 6) + "z".repeat(copied.length - 12) + copied.slice(-6));
    await p.getByText(/This isn't the address shown above/).waitFor();
    await p.getByRole("button", { name: /^Copy exact amount/ }).click();
    assert.equal(await p.evaluate(() => navigator.clipboard.readText()), "129.00");
    await p.locator(".ticket").waitFor({ timeout: 25000 });
  });

  await step("coins that need an address switch the method automatically", async () => {
    const p = await newPage();
    await open(p);
    // Networks Recievr can't receive on yet aren't offered at all.
    await moreCoins(p);
    for (const q of ["trx", "sol", "ltc", "doge"]) {
      await p.getByPlaceholder(/Search, or paste/).fill(q);
      await p.getByText(/^Nothing matches/).waitFor();
    }
    await p.keyboard.press("Escape");
    await moreCoins(p);
    // Bitcoin is paid to an address only.
    await p.getByPlaceholder(/Search, or paste/).fill("btc");
    await p.locator(".token").filter({ has: p.locator(".token-symbol", { hasText: /^BTC$/ }) }).click();
    await p.locator(".qr").waitFor();
    await p.getByText("Waiting for your payment").waitFor();
  });

  await step("an unlisted token is refused with a plain reason", async () => {
    const p = await newPage();
    await open(p);
    await moreCoins(p);
    await p.getByPlaceholder(/paste a token address/).fill("0x1111111111111111111111111111111111111111");
    await p.getByRole("button", { name: "Check and get a price" }).click();
    await toast(p, "This token can't be used");
  });

  await step("offline and back online are both announced", async () => {
    const p = await newPage();
    await open(p);
    await p.context().setOffline(true);
    await p.evaluate(() => window.dispatchEvent(new Event("offline")));
    await p.getByText("You're offline").waitFor();
    await p.context().setOffline(false);
    await p.evaluate(() => window.dispatchEvent(new Event("online")));
    await toast(p, "Back online");
  });

  await step("embedded: the store is told, the overlay closes, forged messages are ignored", async () => {
    const p = await newPage({ viewport: { width: 1280, height: 900 } });
    await p.goto(`${B}/demo-store.html`);
    await p.getByRole("button", { name: "Pay with crypto" }).click();
    const f = p.frameLocator('iframe[title="Checkout"]');
    await f.locator(".due-amount").waitFor();
    await pick(f, "USDC", "Arbitrum");
    await f.getByRole("button", { name: /Demo wallet/ }).click();
    await f.locator(".checks").waitFor();
    const sw = f.getByRole("button", { name: /^Switch to / });
    if (await sw.isVisible().catch(() => false)) await sw.click();
    await f.locator(".checks li:last-child.ok").waitFor({ timeout: 8000 });
    await f.locator(".btn-black.btn-lg").click();
    await f.locator(".ticket").waitFor({ timeout: 20000 });
    await p.getByText("Payment received").waitFor();
    await f.getByRole("button", { name: "Done" }).click();
    await p.locator("iframe").waitFor({ state: "detached", timeout: 3000 });
    await p.getByRole("button", { name: "Pay with crypto" }).click();
    await p.evaluate(() => {
      document.getElementById("status").textContent = "";
      window.postMessage({ source: "recievr-checkout", type: "completed", sessionId: "sess_demo000001" }, "*");
    });
    await p.waitForTimeout(300);
    assert.equal(await p.locator("#status").innerText(), "");
  });

  await step("responsive: no sideways scrolling and the pay button in view, 320px to 1440px", async () => {
    for (const [w, h] of [[320, 700], [390, 844], [768, 1024], [1280, 860], [1440, 900]]) {
      const p = await newPage({ viewport: { width: w, height: h } });
      await open(p);
      await moreCoins(p);
      assert.equal(await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 0, `${w}px coin sheet overflow`);
      await p.getByRole("button", { name: "Close" }).click();
      await pick(p, "ETH", "Ethereum");
      await p.getByRole("button", { name: /Demo wallet/ }).click();
      await p.locator(".checks li:last-child.ok").waitFor();
      assert.equal(await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 0, `${w}px overflow`);
      const visible = await p.locator(".btn-black.btn-lg").evaluate((e) => {
        const r = e.getBoundingClientRect();
        return r.top >= 0 && r.bottom <= window.innerHeight;
      });
      assert.ok(visible, `${w}px: pay button off screen`);
      await p.context().close();
    }
  });

  await step("coin first, then network: one USDC, its networks with fee and time, cheapest first", async () => {
    const p = await newPage();
    await open(p);
    assert.equal(await p.locator(".coin-row", { hasText: "USDC" }).count(), 1, "USDC appears once");
    await p.getByRole("button", { name: /^USDC,/ }).click();
    await p.getByRole("heading", { name: "Choose a network" }).waitFor();
    const names = await p.locator(".net-name").allInnerTexts();
    assert.ok(names.length >= 4, `networks: ${names}`);
    assert.ok(!names.some((n) => /Unichain|Dogecoin/.test(n)), "only the allowed networks");
    assert.match(await p.locator(".net-row").first().innerText(), /Low fee/);
    assert.match(await p.locator(".net-row").last().innerText(), /High fee/, "Ethereum's high fee sorts last");
    await p.getByRole("button", { name: /^Base(,|$)/ }).click();
    await p.getByText("on Base", { exact: true }).waitFor();
  });

  await step("the coin used last time is offered first next time", async () => {
    const p = await newPage();
    await open(p);
    await p.getByRole("button", { name: /^BTC,/ }).click();
    await p.getByText("on Bitcoin", { exact: true }).waitFor();
    await open(p);
    assert.match(await p.locator(".coin-row").first().innerText(), /BTC\s*Last used/);
    await p.getByRole("button", { name: /^BTC, on Bitcoin, used last time/ }).waitFor();
  });

  await step("a coin on one network skips the network step", async () => {
    const p = await newPage();
    await open(p);
    await p.getByRole("button", { name: /^BTC,/ }).click();
    await p.locator(".qr").waitFor();
    await p.getByText("on Bitcoin", { exact: true }).waitFor();
  });

  await step("the address is for this payment only and shows when it expires", async () => {
    const p = await newPage();
    await open(p);
    await pickAddress(p, "USDT", "Ethereum");
    await p.getByText(/For this payment only\. Ends in 5\d:\d\d/).waitFor();
  });

  await step("switching between wallet and address keeps the same coin", async () => {
    const p = await newPage();
    await open(p);
    await pick(p, "USDC", "Arbitrum");
    await p.getByRole("button", { name: "Send to an address instead" }).click();
    await p.locator(".qr").waitFor();
    await p.getByText("on Arbitrum", { exact: true }).waitFor();
    await p.getByRole("button", { name: "Pay from a browser wallet instead" }).click();
    await p.getByRole("button", { name: /Demo wallet/ }).waitFor();
  });

  await step("journey: waiting, seen, confirming, confirmed, then the receipt asks one question", async () => {
    const p = await newPage();
    await open(p);
    await pickAddress(p, "USDT", "Ethereum");
    await p.locator(".listening", { hasText: "Waiting for your payment" }).waitFor();
    await p.locator(".orb-confirming").waitFor({ timeout: 15000 });
    await p.locator(".tl-now", { hasText: "Confirming" }).waitFor();
    await p.locator(".orb-confirmed").waitFor({ timeout: 15000 });
    await p.getByRole("heading", { name: "Payment confirmed" }).waitFor();
    assert.equal(await p.locator(".ticket").count(), 0, "the confirmed moment shows before the receipt");
    await p.locator(".ticket").waitFor({ timeout: 6000 });
    await p.getByRole("heading", { name: "Payment complete" }).waitFor();
    await p.getByRole("radio", { name: "Loved it" }).click();
    await p.locator("#rate-comment").fill("Quick and clear.");
    await p.getByRole("button", { name: "Send", exact: true }).click();
    await p.getByText("Thanks for telling us").waitFor();
  });

  await step("report: plain choices, a transaction check, and a person when asked", async () => {
    const p = await newPage();
    await open(p);
    await pickAddress(p, "USDT", "Ethereum");
    await p.getByRole("button", { name: /Already sent it/ }).click();
    const sheet = p.getByRole("dialog", { name: "Tell us what happened" });
    await sheet.waitFor();
    assert.equal(await sheet.getByRole("button", { name: "Send" }).isDisabled(), true, "nothing to send before a choice");
    await sheet.getByText("I sent it, but it isn't showing").click();
    await sheet.getByLabel(/Transaction ID/).fill("0x" + "ab".repeat(32));
    await sheet.getByRole("button", { name: "Check my payment" }).click();
    await p.getByRole("status").filter({ hasText: "We can't see that transaction yet" }).waitFor();
    await p.getByRole("button", { name: "Ask a person to look" }).click();
    await p.getByText("A person will look at this").waitFor();
    await p.getByText(/^Reference /).waitFor();
    await p.getByRole("button", { name: "Done" }).click();
    assert.equal(await p.locator(".report-sheet[role]").count(), 0);
  });

  // Every text comes from the same lists the page uses, so this can't drift from them.
  const { es, pt, fr } = await import("./languages.mjs");
  for (const [code, words, locale] of [["es", es, "es-MX"], ["pt", pt, "pt-BR"], ["fr", fr, "fr-FR"]]) {
    await step(`language ${code}: follows the browser, no English left, everything fits a 320px phone`, async () => {
      const p = await newPage({ viewport: { width: 320, height: 640 }, locale });
      const say = (k, vars = {}) => words[k].replace(/\{(\w+)\}/g, (_, n) => vars[n] ?? "");
      const english = Object.keys(words).filter((k) => k !== words[k] && !k.includes("{") && k.trim().length > 6);
      const check = async (where) => {
        if (process.env.SHOTS) await p.screenshot({ path: `${process.env.SHOTS}/${code}-${where}.png`, fullPage: true });
        const r = await p.evaluate(() => {
          const lines = [];
          const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
          while (walk.nextNode()) if (walk.currentNode.parentElement.checkVisibility()) lines.push(walk.currentNode.data.trim());
          for (const e of document.querySelectorAll("[aria-label],[placeholder],[title]")) for (const a of ["aria-label", "placeholder", "title"]) lines.push(e.getAttribute(a) ?? "");
          const cut = [...document.querySelectorAll("button, h1, h2, p, dt, dd, label, .tag, .fee, a")].filter((e) => !e.classList.contains("sr-only") && e.checkVisibility() && e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== "inline").map((e) => e.innerText.slice(0, 60));
          return { lines, cut, wide: document.documentElement.scrollWidth - innerWidth };
        });
        assert.deepEqual(r.lines.filter((l) => english.includes(l)), [], `English on ${where}`);
        assert.deepEqual(r.cut, [], `cut off on ${where}`);
        assert.ok(r.wide <= 0, `${where} scrolls sideways by ${r.wide}px`);
      };
      await open(p);
      assert.equal(await p.locator("html").getAttribute("lang"), code);
      const local = await p.locator(".local-price").innerText();
      assert.match(local, { es: /2[.,]?575/, pt: /732/, fr: /121/ }[code]);
      await check("1-coins");
      await p.getByRole("button", { name: /^USDC,/ }).click();
      await check("2-networks");
      await p.getByRole("button", { name: /^Ethereum(,|$)/ }).click();
      await p.locator(".wallet-row").waitFor();
      await check("3-wallet");
      await p.getByRole("button", { name: say("Send to an address instead") }).click();
      await p.locator(".copy-field.address").waitFor();
      await p.locator(".copy-field.address .copy-bar").click();
      await toast(p, say("{label} copied", { label: words.Address }));
      await p.locator("#paste-check").fill("0x" + "12".repeat(20));
      await check("4-address");
      await p.getByRole("button", { name: say("Already sent it and nothing's happening? Tell us") }).click();
      await p.getByText(say("I sent it, but it isn't showing")).click();
      await check("5-report");
      await p.locator(".report-sheet input.mono").fill("0x" + "ab".repeat(32));
      await p.getByRole("button", { name: say("Check my payment") }).click();
      await p.getByText(say("We can't see that transaction yet")).waitFor();
      await check("6-report-answer");
      await p.keyboard.press("Escape");
      await p.getByRole("button", { name: say("Pay from a browser wallet instead") }).click();
      await p.locator(".wallet-row").click();
      await p.locator(".checks").waitFor();
      await check("7-connected");
      const sw = p.locator(".check-btn");
      if (await sw.count()) await sw.click();
      await p.locator(".btn-black.btn-lg:enabled").click({ timeout: 8000 });
      await p.locator(".timeline").waitFor();
      await check("8-progress");
      await p.locator(".ticket").waitFor({ timeout: 20000 });
      await check("9-receipt");
      await p.locator(".face").nth(4).click();
      await check("10-rating");
    });
  }

  await step("language: a link can ask for one, the customer's own choice wins and is remembered", async () => {
    const p = await newPage();
    await open(p, "&lang=pt");
    await p.getByText(pt["Amount due"]).waitFor();
    await p.locator(".foot-lang").selectOption("fr");
    await p.getByText(fr["Amount due"]).waitFor();
    await open(p, "&lang=pt");
    await p.getByText(fr["Amount due"]).waitFor();
    await p.locator(".foot-lang").selectOption("en");
    await p.getByText("Amount due").waitFor();
  });

  const bank = async (how, ctx = {}) => {
    const p = await newPage({ viewport: { width: 390, height: 844 }, locale: "pt-BR", ...ctx });
    await p.goto(`${B}/?session=sess_demo0000${how}&local=${how}&lang=en`);
    await p.getByRole("button", { name: /^Bank transfer/ }).click();
    return p;
  };
  const upToSend = async (p) => {
    await p.getByRole("button", { name: "Confirm who you are" }).click();
    await p.getByRole("button", { name: /^Pay R\$/ }).click();
    await p.getByText("Send exactly").waitFor();
  };

  await step("bank transfer: price in their own money, who they are first, then where to pay, then a receipt", async () => {
    const p = await bank("well");
    await p.getByText("First, confirm who you are.").waitFor();
    assert.equal(await p.getByLabel("Your bank is in").inputValue(), "BR", "their own country is picked");
    assert.equal(await p.getByRole("button", { name: /^Pay R/ }).count(), 0, "no paying before we know who it is");
    await p.getByLabel("Your bank is in").selectOption("DE");
    await p.getByText("SEPA Instant, from your own bank app").waitFor();
    await p.getByLabel("Your bank is in").selectOption("BR");
    await usable(p, "bank transfer, the price");
    if (process.env.SHOTS) await p.screenshot({ path: `${process.env.SHOTS}/local-1.png` });
    await upToSend(p);
    for (const x of ["00012345678", "K7Q2RM", "Lucia Prado Lima", "708.21"]) await p.getByText(x, { exact: true }).waitFor();
    assert.equal(await p.getByRole("button", { name: "Back", exact: true }).count(), 0, "no second way to pay while this one is open");
    const sent = p.getByRole("button", { name: "I've sent it" });
    const box = await sent.boundingBox();
    assert.ok(box && box.y + box.height <= 844, "the button that protects them is on screen without scrolling");
    await usable(p, "bank transfer, where to pay");
    if (process.env.SHOTS) await p.screenshot({ path: `${process.env.SHOTS}/local-2.png` });
    await sent.click();
    await p.getByRole("heading", { name: "Waiting for your transfer" }).waitFor();
    if (process.env.SHOTS) await p.screenshot({ path: `${process.env.SHOTS}/local-3.png` });
    await usable(p, "bank transfer, waiting");
    await p.getByRole("heading", { name: "Payment complete" }).waitFor();
    await p.getByText("Pix", { exact: true }).waitFor();
    if (process.env.SHOTS) await p.screenshot({ path: `${process.env.SHOTS}/local-4.png` });
  });

  await step("bank transfer: someone we can't check, nobody free, and a payment a person must settle each say what to do", async () => {
    const no = await bank("no");
    await no.getByRole("button", { name: "Confirm who you are" }).click();
    await no.getByText("We couldn't confirm who you are. Pay another way.").waitFor();
    await no.getByRole("button", { name: "Pay another way" }).click();
    await no.getByRole("button", { name: /^USDC,/ }).waitFor();
    const none = await bank("nobody");
    await none.getByText("Nobody can take this right now.").waitFor();
    assert.equal(await none.getByRole("button", { name: "Confirm who you are" }).count(), 0, "no papers asked for nothing");
    const help = await bank("help");
    await upToSend(help);
    await help.getByRole("button", { name: "I've sent it" }).click();
    await help.getByRole("heading", { name: "We're checking your payment" }).waitFor();
    await help.getByText("Don't pay again.").waitFor();
  });

  const card = async (how) => {
    const p = await newPage({ viewport: { width: 390, height: 844 } });
    await p.goto(`${B}/?session=sess_demo0000card&card=${how}&lang=en`);
    return p;
  };
  await step("card: one tap to the card page, then paid on the server's word, and a receipt with no transaction on it", async () => {
    const p = await card("well");
    const row = p.getByRole("button", { name: /^Card/ });
    await row.getByText("Apple Pay, Google Pay").waitFor();
    await usable(p, "card, choosing");
    if (process.env.SHOTS) await p.screenshot({ path: `${process.env.SHOTS}/card-1.png` });
    assert.equal(await p.locator("input").count(), 0, "nowhere to type a card here");
    await row.click();
    await p.getByRole("heading", { name: "Waiting for your card payment" }).waitFor();
    await usable(p, "card, waiting");
    if (process.env.SHOTS) await p.screenshot({ path: `${process.env.SHOTS}/card-2.png` });
    await p.getByRole("heading", { name: "Payment complete" }).waitFor();
    assert.equal(await p.getByText("Transaction", { exact: true }).count(), 0);
    await usable(p, "card, receipt");
    if (process.env.SHOTS) await p.screenshot({ path: `${process.env.SHOTS}/card-3.png` });
  });
  await step("card: changing your mind closes the card page first, then shows every other way", async () => {
    const p = await card("stay");
    await p.getByRole("button", { name: /^Card/ }).click();
    await p.getByRole("button", { name: "Pay another way" }).click();
    await p.getByRole("button", { name: /^USDC,/ }).waitFor();
  });
  await step("card: the tab the card page opened in never shows a checkout of its own", async () => {
    const p = await newPage();
    await p.goto(`${B}/?session=sess_0123456789&card=back`);
    await p.getByRole("heading", { name: "You can close this tab" }).waitFor();
    assert.equal(await p.getByText("Amount due").count(), 0);
  });

  const waits = async (how) => {
    const p = await newPage({ viewport: { width: 390, height: 844 } });
    await p.goto(`${B}/?session=sess_demo0000hold&hold=${how}&lang=en`);
    return p;
  };
  await step("pay when it arrives: what it means is said first, an email is needed, then the money waits", async () => {
    const p = await waits("offer");
    await p.getByRole("button", { name: /^USDC,/ }).click();
    await p.getByRole("button", { name: /Arbitrum/ }).first().click();
    await p.getByText("Pay when it arrives").click();
    await p.getByText("Northwind Audio has 5 days to send it, or you get everything back.").waitFor();
    await p.getByRole("button", { name: /Demo wallet/ }).click();
    const sw = p.getByRole("button", { name: /^Switch to/ });
    if (await sw.waitFor({ timeout: 2_000 }).then(() => true, () => false)) await sw.click();
    const pay = p.getByRole("button", { name: "Confirm and pay" });
    await p.getByText(/^You have /).waitFor();
    assert.ok(await pay.isDisabled(), "not without a way to reach them");
    await p.getByLabel("Your email, so you can come back").fill("sam@example.com");
    await usable(p, "protected, the choice");
    if (process.env.SHOTS) await p.screenshot({ path: `${process.env.SHOTS}/hold-1.png`, fullPage: true });
    await pay.click();
    await p.getByRole("heading", { name: "Waiting for Northwind Audio to send it" }).waitFor();
    assert.equal(await p.getByRole("button", { name: "Something's wrong" }).count(), 0, "nothing to object to before it's sent");
    await usable(p, "protected, waiting to be sent");
  });
  await step("on its way: one tap says it came, one says it's wrong, and what happened can be written", async () => {
    const p = await waits("sent");
    await p.getByRole("heading", { name: "It's on its way" }).waitFor();
    await p.getByText("Sent: DHL 4471 9920").waitFor();
    await usable(p, "protected, on its way");
    if (process.env.SHOTS) await p.screenshot({ path: `${process.env.SHOTS}/hold-2.png`, fullPage: true });
    await p.getByRole("button", { name: "Something's wrong" }).click();
    await p.getByRole("heading", { name: "Your money is safe while we sort this out" }).waitFor();
    await p.getByLabel("What happened?").fill("The box was empty");
    await p.getByRole("button", { name: "Send", exact: true }).click();
    await p.getByText("The box was empty", { exact: true }).waitFor();
    await usable(p, "protected, disputed");
    if (process.env.SHOTS) await p.screenshot({ path: `${process.env.SHOTS}/hold-3.png`, fullPage: true });
    const q = await waits("sent");
    await q.getByRole("button", { name: "I have it. Pay the shop" }).click();
    await q.getByRole("heading", { name: "Payment complete" }).waitFor();
  });

  await step("bank transfer isn't shown where it isn't offered, and its screens load only when chosen", async () => {
    const p = await newPage();
    const got = [];
    p.on("request", (r) => got.push(r.url()));
    await p.goto(`${B}/?session=sess_demo000001`);
    await p.locator(".due-amount").waitFor();
    await p.waitForTimeout(800);
    assert.equal(await p.getByRole("button", { name: /^Bank transfer/ }).count(), 0);
    assert.equal(got.some((u) => /\/Local-/.test(u)), false);
  });

  await step("every screen above is usable at four widths, light and dark", async () => {
    const u = usability();
    assert.equal(u.problems.length, 0, `${u.screens} screens, ${u.problems.length} found:\n  ${u.problems.join("\n  ")}`);
  });

  await step("no errors, failed requests or dialogs anywhere", async () => {
    assert.deepEqual(errors, []);
  });
} finally {
  await browser.close();
  stop();
}

const failed = results.filter(([r]) => r === "FAIL").length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
