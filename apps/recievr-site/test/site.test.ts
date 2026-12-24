/**
 * The public site, checked without a browser: copy rules, the network list
 * against the catalog, colour contrast, and that nothing is loaded from
 * another site.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { CHAINS, RECEIVING_CHAINS, FEE_BPS, centsToUnits, splitFee } from "@recievr/core";
import { REF_RE, keepRef, readRef } from "../src/ref.js";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
/** What a visitor reads: tags, comments, code samples and the sprite removed. */
const visible = html
  .replace(/<!--[\s\S]*?-->/g, " ")
  .replace(/<svg[\s\S]*?<\/svg>/g, " ")
  .replace(/<pre[\s\S]*?<\/pre>/g, " ")
  .replace(/<(script|template|head)[\s\S]*?<\/\1>/g, " ")
  .replace(/<[^>]+>/g, " ")
  .replace(/\s+/g, " ");

test("copy: no em or en dashes anywhere a visitor can read", () => {
  for (const [name, text] of [["page", html], ["styles", css]] as const) {
    assert.doesNotMatch(text, /[—–]/, `${name} has an em or en dash`);
  }
  assert.doesNotMatch(visible, /\s-\s/, "a hyphen used as a dash");
});

test("copy: no vendor or internal system names, no status codes", () => {
  const banned = ["Stripe", "Coinbase", "Circle", "Tether", "Uniswap", "Chainlink", "Binance", "MetaMask", "Postgres", "Fastify", "PGlite", "Vite", "Cloudflare", "Mailgun", "Anthropic", "Claude", "MCP", "Senfive", "engine", "signer", "webhook_url", "HTTP", "404", "500"];
  for (const word of banned) assert.ok(!new RegExp(`\\b${word}\\b`, "i").test(visible), `"${word}" in visible copy`);
});

test("no audit, licence or certification claims until we hold them", () => {
  assert.doesNotMatch(visible, /\baudited\b|\bcertified\b|\blicensed\b|\bSOC ?2\b|\bISO ?27001\b|\bregulated\b/i);
});

test("the network list is only the networks payments can be received on", () => {
  const listed = [...html.matchAll(/data-chain="([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual([...listed].sort(), [...RECEIVING_CHAINS].sort());
  for (const id of RECEIVING_CHAINS) assert.match(html, new RegExp(`data-chain="${id}">[\\s\\S]*?${CHAINS[id].name}</li>`), `${id} is labelled ${CHAINS[id].name}`);
  assert.match(html, new RegExp(`data-chain-count>${RECEIVING_CHAINS.length}<`));
  assert.match(html, new RegExp(`<b class="num">${RECEIVING_CHAINS.length}</b> networks`));
});

test("the fee and the worked example agree with the contract's rounding", () => {
  assert.ok(visible.includes(`${FEE_BPS / 100}%`), "fee not shown");
  // $120.00 in a 6-decimal dollar coin, fee rounded down as the contract does.
  const { merchant, fee } = splitFee(centsToUnits(12_000, 6), FEE_BPS);
  assert.equal(fee * 100n, centsToUnits(12_000, 6), "example chosen so nothing rounds");
  const shown = (Number(merchant) / 1e6).toFixed(2);
  assert.equal(shown, "118.80");
  assert.ok(visible.includes(`$120.00 payment pays you ${shown} USDC`));
  assert.ok(visible.includes(`+${shown} USDC`));
});

test("nothing loads from another site; the page carries a strict policy", () => {
  assert.doesNotMatch(html, /<script[^>]+src="https?:/);
  assert.doesNotMatch(html, /<link[^>]+href="https?:/);
  assert.doesNotMatch(html, /<img[^>]+src="https?:/);
  assert.doesNotMatch(css, /url\(\s*["']?(https?:|data:)/);
  assert.doesNotMatch(html, /\son[a-z]+="/, "inline event handler");
  assert.doesNotMatch(html.replace(/<svg[\s\S]*?<\/svg>/g, ""), /\sstyle="/, "inline style attribute");
  const meta = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1] ?? "";
  assert.match(meta, /default-src 'none'/);
  assert.match(meta, /script-src 'self'(;|$)/);
  assert.doesNotMatch(meta, /unsafe-inline|unsafe-eval|\*/);
  const headers = readFileSync(new URL("../public/_headers", import.meta.url), "utf8");
  assert.match(headers, /frame-ancestors 'none'/);
  assert.match(headers, /Strict-Transport-Security/);
  // the only frame is the test checkout, and it loads on request
  assert.equal([...html.matchAll(/<iframe/g)].length, 1);
  assert.match(html, /<template data-try-template>\s*<iframe[^>]+sandbox="/);
});

test("referral code: only the exact shape, kept for the visit, put into sign-up and sign-in", () => {
  // Same alphabet the engine draws codes from: no 0, 1, I or O.
  assert.ok(REF_RE.test("ABCD2345"));
  for (const bad of ["ABCD234", "ABCD23450", "ABCD2340", "abcd 234", "<script>", "ABCDIO23"]) assert.ok(!REF_RE.test(bad), bad);
  const mem = new Map<string, string>();
  const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
  assert.equal(readRef("?ref=abcd2345", store), "ABCD2345");
  assert.equal(readRef("", store), "ABCD2345", "kept for the visit");
  assert.equal(readRef("?ref=javascript:alert(1)", store), "ABCD2345", "a bad code never replaces a good one");
  const input = { value: "", disabled: true };
  const link = { href: "https://app.recievr.com/signin" };
  const doc = { querySelectorAll: (q: string) => (q.startsWith("input") ? [input] : [link]) } as unknown as Document;
  keepRef("?ref=WXYZ6789", store, doc);
  assert.deepEqual(input, { value: "WXYZ6789", disabled: false });
  assert.equal(link.href, "https://app.recievr.com/signin?ref=WXYZ6789");
});

/* ---------- contrast ---------- */
const lum = (hex: string) => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * (c[0] as number) + 0.7152 * (c[1] as number) + 0.0722 * (c[2] as number);
};
const ratio = (a: string, b: string) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
};
const tok = Object.fromEntries([...css.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-f]{6})\s*;/gi)].map((m) => [m[1], (m[2] as string).toLowerCase()]));

test("text meets WCAG AA on every surface it sits on", () => {
  for (const k of ["page", "white", "raised", "text-1", "text-2", "text-3", "accent", "accent-bg", "ok", "ok-bg", "ink-0", "ink-1", "ink-2", "ink-text", "ink-text-2"]) assert.ok(tok[k], `--${k} missing: update this test`);
  for (const bg of ["page", "white", "raised"]) {
    for (const fg of ["text-1", "text-2", "text-3", "ok"]) {
      const r = ratio(tok[fg] as string, tok[bg] as string);
      assert.ok(r >= 4.5, `${fg} on ${bg}: ${r.toFixed(2)}`);
    }
  }
  for (const bg of ["ink-0", "ink-1", "ink-2"]) {
    for (const fg of ["ink-text", "ink-text-2"]) {
      const r = ratio(tok[fg] as string, tok[bg] as string);
      assert.ok(r >= 4.5, `${fg} on ${bg}: ${r.toFixed(2)}`);
    }
  }
  // code colours on the code window, the pay button, the selected coin, placeholders
  for (const fg of ["#d7dbe4", "#8fb4ff", "#9fd8b5", "#f0d79a", "#f2b38a", "#8a91a3"]) assert.ok(ratio(fg, tok["ink-0"] as string) >= 4.5, `${fg} on code`);
  assert.ok(ratio("#ffffff", tok.accent as string) >= 4.5, "text on the accent");
  assert.ok(ratio(tok["text-1"] as string, tok["accent-bg"] as string) >= 4.5, "selected coin");
  assert.ok(ratio("#6b7180", "#ffffff") >= 4.5, "placeholder");
  assert.ok(ratio("#8e95a5", tok["ink-2"] as string) >= 4.5, "placeholder on dark");
  assert.ok(ratio(tok.ok as string, tok["ok-bg"] as string) >= 4.5, "settled text");
});

test("the look follows its direction: no hue gradients, glows, blur, heavy weights or loops", () => {
  assert.doesNotMatch(css, /background-clip:\s*text|backdrop-filter|filter:\s*blur|radial-gradient/, "gradient text, glass, blur or colour washes");
  // Gradients only as a tone shift inside one neutral: the pill's finish and the dark stage.
  for (const [g] of css.matchAll(/linear-gradient\([^;]*?\)\s*(?=[;,]|\s\d)/g)) {
    for (const [hex] of g.matchAll(/#[0-9a-f]{6}/gi)) {
      const [r, gr, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
      assert.ok(Math.max(r, gr, b) - Math.min(r, gr, b) <= 24, `${hex} in a gradient is a hue, not a tone: ${g}`);
    }
  }
  assert.doesNotMatch(css, /font-weight:\s*[7-9]00|\b[7-9]00 \d+px/, "weights above 600");
  assert.doesNotMatch(css, /animation[^;]*infinite/, "a looping animation");
  assert.doesNotMatch(css, /text-transform:\s*uppercase/, "uppercase labels");
  assert.doesNotMatch(css, /transition:\s*all/, "transition all");
  for (const [, v] of css.matchAll(/(?<![a-z-])(?:padding|margin|gap|height|top)[a-z-]*:\s*([^;]+);/g)) {
    for (const px of (v as string).matchAll(/(\d+)px/g)) if (Number(px[1]) > 2) assert.equal(Number(px[1]) % 4, 0, `${px[0]} is off the 4 px grid in "${v}"`);
  }
});

test("the night scene: five coins on the left, one dollar coin on the right, drawn from money glyphs", async () => {
  const { scene, pick, CHARS } = await import("../src/glyphs.js");
  for (const [w, h] of [[880, 720], [390, 320]] as const) {
    const coins = scene(w, h);
    const to = coins[coins.length - 1]!;
    assert.equal(coins.length, 6);
    assert.equal(to.id, "usdc");
    for (const c of coins.slice(0, -1)) {
      assert.ok(c.x + c.r < to.x - to.r, `${c.id} sits left of the dollar coin at ${w}`);
      assert.ok(c.r < to.r, `${c.id} is smaller than the dollar coin`);
      assert.ok(c.x - c.r >= 0 && c.y - c.r >= 0 && c.y + c.r <= h, `${c.id} fits the field at ${w}`);
    }
    assert.ok(to.x + to.r <= w, `the dollar coin fits at ${w}`);
  }
  assert.equal(pick(0), ".");
  assert.equal(pick(1), "$");
  assert.match(CHARS, /^[.:0-9$]+$/);
});

test("the logo on the page is the brand file, and the tab icon is the brand icon", () => {
  const brand = readFileSync(new URL("../../../brand/recievr-logo.svg", import.meta.url), "utf8");
  const inner = brand.match(/<g .*<\/g>/s)?.[0];
  const vb = brand.match(/viewBox="([^"]+)"/)?.[1];
  assert.ok(inner && vb);
  assert.ok(html.includes(`<symbol id="logo" viewBox="${vb}">${inner}</symbol>`), "run brand/make-logo.mjs and copy the logo into the sprite");
  assert.doesNotMatch(html, /#mark/, "the old symbol beside the name is gone");
  assert.equal(readFileSync(new URL("../public/favicon.svg", import.meta.url), "utf8"), readFileSync(new URL("../../../brand/recievr-icon.svg", import.meta.url), "utf8"));
});

test("no dead links: every in-page link has its section, no paths to pages that don't exist", () => {
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  for (const [, href = ""] of html.matchAll(/<a[^>]+href="([^"]+)"/g)) {
    if (href.startsWith("#")) assert.ok(ids.has(href.slice(1)), `${href} has no target`);
    else if (href.startsWith("/")) {
      const [path = "", section] = href.split("#");
      const page = path === "/" ? "../index.html" : path.endsWith("/") ? `..${path}index.html` : `../public${path}`;
      assert.ok(existsSync(new URL(page, import.meta.url)), `${href}: no such page`);
      // A link to a section of another page needs that section to exist there.
      if (section) assert.ok(readFileSync(new URL(page, import.meta.url), "utf8").includes(` id="${section}"`), `${href}: no such section`);
    }
    else assert.match(href, /^%VITE_SIGN(IN|UP)_URL%$/, `${href}: unexpected destination`);
  }
});

test("the static server sends every _headers rule, and assets keep the site-wide headers too", async () => {
  const { nginxConf, parseHeaders } = await import("../deploy/nginx-conf.js");
  const text = readFileSync(new URL("../public/_headers", import.meta.url), "utf8");
  const conf = nginxConf(text);
  const site = parseHeaders(text).find((r) => r.path === "/*")?.headers ?? [];
  for (const name of ["Content-Security-Policy", "Strict-Transport-Security", "X-Content-Type-Options", "X-Frame-Options"]) assert.ok(site.some(([k]) => k === name), name);
  const blocks = conf.split(/\n  location /).slice(1);
  assert.ok(blocks.length >= 2);
  // nginx forgets server-level add_header inside a location with its own, so every location that adds any must add all.
  for (const b of blocks.filter((x) => x.includes("add_header"))) for (const [k] of site) assert.ok(b.includes(`add_header ${k} `), `${k} missing in location ${b.split("\n")[0]}`);
  assert.match(conf, /location \^~ \/assets\/ \{[^}]*Cache-Control "public, max-age=31536000, immutable"/);
  assert.match(conf, /location = \/_headers \{ return 404; \}/);
  assert.throws(() => nginxConf('/*\n  X-Test: a"b\n'));
});

test("scrapers: robots.txt and the static server turn away the same crawlers; people and assistants get through", async () => {
  const { nginxConf, SCRAPERS } = await import("../deploy/nginx-conf.js");
  const robots = readFileSync(new URL("../public/robots.txt", import.meta.url), "utf8");
  for (const bot of SCRAPERS) assert.ok(robots.includes(`User-agent: ${bot}\n`), `${bot} is in robots.txt`);
  const conf = nginxConf(readFileSync(new URL("../public/_headers", import.meta.url), "utf8"));
  assert.match(conf, /limit_req zone=recievr_site/);
  const rule = new RegExp(conf.match(/"~\*\((.*)\)" 1;/)![1]!, "i");
  assert.ok(rule.test("Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2)"));
  for (const ok of ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", "ChatGPT-User/1.0", "Claude-User/1.0", "Googlebot/2.1"]) assert.ok(!rule.test(ok), `${ok} gets through`);
  assert.ok(existsSync(new URL("../public/llms.txt", import.meta.url)));
});

test("text pages: each one exists, links only to pages that exist, and names no vendor or uses an em dash", () => {
  for (const slug of ["terms", "payer-terms", "privacy", "acceptable-use", "docs"]) {
    const page = readFileSync(new URL(`../${slug}/index.html`, import.meta.url), "utf8");
    for (const [, href = ""] of page.matchAll(/<a[^>]+href="([^"]+)"/g)) {
      if (href.startsWith("#")) assert.ok(page.includes(` id="${href.slice(1)}"`), `${slug}: ${href} has no target`);
      else if (href.startsWith("/")) assert.ok(existsSync(new URL(href.endsWith("/") ? (href === "/" ? "../index.html" : `..${href}index.html`) : `../public${href}`, import.meta.url)), `${slug}: ${href}`);
      else assert.match(href, /^(%VITE_SIGN(IN|UP)_URL%|mailto:(support|legal)@recievr\.com)$/, `${slug}: ${href}`);
    }
    assert.doesNotMatch(page, /\u2014/, `${slug} has an em dash`);
  }
});
