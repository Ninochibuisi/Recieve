/**
 * Browser tests for the public site, against the built files (run `pnpm build` first).
 * Run: pnpm --filter @recievr/site e2e
 *
 * Layout from 320 px up with no sideways scroll, no errors or policy
 * violations, nothing fetched from another site until a visitor asks for the
 * test checkout, the referral code carried into sign-up, keyboard tabs,
 * no looping motion, reduced motion, and the script budget.
 */
import { usability, usable } from "../../../brand/test/usable.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { chromium } from "playwright";

const ROOT = new URL("..", import.meta.url).pathname;
const PORT = 5399;
const B = `http://127.0.0.1:${PORT}`;
const server = spawn("pnpm", ["exec", "vite", "preview", "--host", "127.0.0.1", "--port", String(PORT), "--strictPort"], { cwd: ROOT, stdio: "ignore", detached: true });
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
  throw new Error("preview server did not start (did you run pnpm build?)");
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
  const ctx = await browser.newContext(opts);
  const p = await ctx.newPage();
  shown = p;
  await p.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) => console.error(`CSP: ${e.violatedDirective} ${e.blockedURI}`));
  });
  p.on("pageerror", (e) => errors.push(e.message));
  p.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  return p;
};

try {
  await step("no sideways scroll at any width from 320 px up", async () => {
    for (const width of [320, 360, 390, 430, 600, 768, 900, 1024, 1280, 1440, 1920]) {
      const p = await newPage({ viewport: { width, height: 800 } });
      await p.goto(B, { waitUntil: "networkidle" });
      const [sw, cw] = await p.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
      assert.ok(sw <= cw, `${width}px: content is ${sw}px wide`);
      // nothing pokes out of the page either, even where overflow is clipped
      const wide = await p.evaluate(() => {
        const out = [];
        for (const el of document.querySelectorAll("main *, header *, footer *")) {
          const r = el.getBoundingClientRect();
          if (r.width && (r.right > window.innerWidth + 1 || r.left < -1) && !el.closest(".sprite, pre, .tabs")) out.push(`${el.tagName.toLowerCase()}.${el.className}`);
        }
        return out.slice(0, 5);
      });
      assert.deepEqual(wide, [], `${width}px: ${wide.join(", ")}`);
      await p.context().close();
    }
  });

  await step("nothing is fetched from another site until the visitor opens the test checkout", async () => {
    const p = await newPage({ viewport: { width: 1280, height: 800 } });
    const foreign = [];
    p.on("request", (r) => !r.url().startsWith(B) && foreign.push(r.url()));
    await p.goto(B, { waitUntil: "networkidle" });
    await p.evaluate(async () => {
      for (let y = 0; y < document.body.scrollHeight; y += 600) {
        window.scrollTo(0, y);
        await new Promise((r) => setTimeout(r, 30));
      }
    });
    await p.waitForTimeout(300);
    assert.deepEqual(foreign, []);
    assert.equal(await p.locator("iframe").count(), 0);
    // asking for it loads exactly the checkout's own address, sandboxed
    await p.route("https://pay.recievr.com/**", (r) => r.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>Checkout</title><p>test checkout</p>" }));
    await p.getByRole("button", { name: /Open the test checkout/ }).click();
    const frame = p.locator("iframe[title='Test checkout']");
    await frame.waitFor();
    assert.match(await frame.getAttribute("src"), /^https:\/\/pay\.recievr\.com\/pay\?session=sess_demo000001&mode=test$/);
    assert.match(await frame.getAttribute("sandbox"), /allow-scripts/);
    assert.doesNotMatch(await frame.getAttribute("sandbox"), /allow-top-navigation|allow-popups/);
    await p.context().close();
  });

  await step("a referral code rides along into sign-up and sign-in, and a bad one is dropped", async () => {
    const p = await newPage({ viewport: { width: 1280, height: 800 } });
    await p.goto(`${B}/?ref=abcd2345`);
    const refs = await p.locator("input[data-ref]").evaluateAll((els) => els.map((e) => [e.value, e.disabled]));
    assert.deepEqual(refs, [["ABCD2345", false], ["ABCD2345", false]]);
    assert.match(await p.locator(".nav-signin").getAttribute("href"), /[?&]ref=ABCD2345$/);
    // the code survives moving around the site in the same visit
    await p.goto(B);
    assert.equal(await p.locator("input[data-ref]").first().inputValue(), "ABCD2345");
    await p.context().close();

    const q = await newPage({ viewport: { width: 1280, height: 800 } });
    await q.goto(`${B}/?ref=%3Cscript%3E`);
    const bad = await q.locator("input[data-ref]").evaluateAll((els) => els.map((e) => [e.value, e.disabled]));
    assert.deepEqual(bad, [["", true], ["", true]], "no code: the field isn't sent at all");
    await q.context().close();
  });

  await step("sign-up asks for an email before going anywhere, then carries it to the sign-up page", async () => {
    const p = await newPage({ viewport: { width: 390, height: 844 } });
    await p.goto(`${B}/?ref=WXYZ6789`);
    await p.route("https://app.recievr.com/**", (r) => r.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>Sign up</title>" }));
    await p.getByRole("button", { name: /Create your account/ }).first().click();
    assert.equal(new URL(p.url()).origin, B, "an empty email must not submit");
    await p.locator("#hero-email").fill("owner@shop.example");
    await Promise.all([p.waitForURL(/app\.recievr\.com\/signup/), p.getByRole("button", { name: /Create your account/ }).first().click()]);
    const u = new URL(p.url());
    assert.equal(u.searchParams.get("email"), "owner@shop.example");
    assert.equal(u.searchParams.get("ref"), "WXYZ6789");
    await p.context().close();
  });

  await step("code samples: tabs by click and by arrow keys, one panel at a time", async () => {
    const p = await newPage({ viewport: { width: 1280, height: 800 } });
    await p.goto(B);
    const visible = () => p.locator('[role="tabpanel"]:not([hidden])').evaluateAll((els) => els.map((e) => e.id));
    assert.deepEqual(await visible(), ["pane-node"]);
    await p.getByRole("tab", { name: "webhook.ts" }).click();
    assert.deepEqual(await visible(), ["pane-hook"]);
    await p.keyboard.press("ArrowRight");
    assert.deepEqual(await visible(), ["pane-test"]);
    assert.equal(await p.evaluate(() => document.activeElement?.id), "tab-test");
    await p.keyboard.press("ArrowRight");
    await p.keyboard.press("ArrowRight");
    assert.deepEqual(await visible(), ["pane-node"], "wraps around");
    await p.context().close();
  });

  await step("questions open without script, and every section link lands on its section", async () => {
    const p = await newPage({ viewport: { width: 1280, height: 800 }, javaScriptEnabled: false });
    await p.goto(B);
    const first = p.locator(".faq details").first();
    await first.locator("summary").click();
    assert.equal(await first.evaluate((d) => d.open), true);
    // without script nothing is hidden waiting for an animation
    assert.equal(await p.locator(".plan").first().evaluate((e) => getComputedStyle(e).opacity), "1");
    for (const id of await p.locator(".nav-links a").evaluateAll((as) => as.map((a) => a.getAttribute("href")))) {
      assert.equal(await p.locator(id).count(), 1, `${id} has no section`);
    }
    await p.context().close();
  });

  await step("motion: nothing loops, and with reduced motion nothing moves at all", async () => {
    const p = await newPage({ viewport: { width: 1280, height: 800 } });
    await p.goto(B, { waitUntil: "networkidle" });
    const stated = Number(await p.locator("#net-title .num").innerText());
    assert.ok(stated > 0, "the heading says how many networks");
    assert.equal(await p.locator("[data-networks] li").count(), stated, "the network list isn't duplicated for a loop, and matches the number in its heading");
    const loops = await p.evaluate(() => document.getAnimations().filter((a) => a.effect?.getTiming().iterations === Infinity).length);
    assert.equal(loops, 0, "an animation runs forever");
    await p.context().close();

    const q = await newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
    await q.goto(B, { waitUntil: "networkidle" });
    assert.equal(await q.locator(".hero h1").evaluate((e) => getComputedStyle(e).animationName), "none");
    assert.equal(await q.locator(".step").first().evaluate((e) => getComputedStyle(e).opacity), "1", "nothing waits to fade in");
    await q.context().close();
  });

  await step("one heading at the top, landmarks, labelled fields, and every image of text has words", async () => {
    const p = await newPage({ viewport: { width: 1280, height: 800 } });
    await p.goto(B);
    assert.equal(await p.locator("h1").count(), 1);
    assert.equal(await p.locator("main").count(), 1);
    for (const id of ["hero-email", "cta-email"]) assert.equal(await p.locator(`label[for="${id}"]`).count(), 1);
    const unnamedButtons = await p.locator("button").evaluateAll((bs) => bs.filter((b) => !(b.innerText.trim() || b.getAttribute("aria-label"))).length);
    assert.equal(unnamedButtons, 0);
    // decorative drawings are hidden from screen readers
    const loudSvgs = await p.locator("main svg:not([aria-hidden='true'])").evaluateAll((ss) => ss.filter((s) => !s.closest("[aria-hidden='true']")).length);
    assert.equal(loudSvgs, 0);
    await p.context().close();
  });

  await step("script stays under 100 KB and the page under 1.2 MB", async () => {
    const dist = `${ROOT}dist/assets`;
    const files = readdirSync(dist);
    const js = files.filter((f) => f.endsWith(".js")).reduce((n, f) => n + statSync(`${dist}/${f}`).size, 0);
    assert.ok(js < 100_000, `${js} bytes of script`);
    const p = await newPage({ viewport: { width: 1280, height: 800 } });
    let bytes = 0;
    p.on("response", async (r) => {
      const b = await r.body().catch(() => Buffer.alloc(0));
      bytes += b.length;
    });
    await p.goto(B, { waitUntil: "networkidle" });
    assert.ok(bytes < 1_200_000, `${bytes} bytes loaded`);
    await p.context().close();
  });

  await step("every screen above is usable at four widths, light and dark", async () => {
    const u = usability();
    assert.equal(u.problems.length, 0, `${u.screens} screens, ${u.problems.length} found:\n  ${u.problems.join("\n  ")}`);
  });

  await step("no errors or policy violations anywhere", async () => {
    assert.deepEqual(errors, []);
  });
} finally {
  await browser.close();
  stop();
}

const failed = results.filter(([r]) => r === "FAIL").length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
