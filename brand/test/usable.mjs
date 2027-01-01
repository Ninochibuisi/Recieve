/**
 * Can anyone use this screen? Run on every screen the browser suites reach, in every app.
 *
 * At phone, small phone, tablet and desktop widths: nothing runs off the side, no words are cut in half, every control
 * is big enough for a thumb, and the floating menu never covers the last thing on the page. With axe, in light and dark:
 * names for every control, readable colours, headings in order, labels on every field.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const AXE = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
const WIDTHS = [
  [320, 640],
  [390, 844],
  [768, 1024],
  [1280, 800],
];
const found = new Map();
let screens = 0;

const settle = (page) =>
  page.evaluate(async () => {
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    await Promise.race([Promise.allSettled(document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations !== Infinity).map((a) => a.finished)), new Promise((r) => setTimeout(r, 900))]);
  });

function layout(phone) {
  const out = [];
  const label = (e) => `${e.tagName.toLowerCase()}.${String(e.className?.baseVal ?? e.className).split(" ").slice(0, 2).join(".")} "${(e.getAttribute("aria-label") ?? e.innerText ?? "").trim().slice(0, 40)}"`;
  const wide = document.documentElement.scrollWidth - document.documentElement.clientWidth;
  if (wide > 0) {
    const worst = [...document.querySelectorAll("body *")].filter((e) => e.getBoundingClientRect().right > innerWidth + 1 && e.checkVisibility()).pop();
    out.push(`runs ${wide}px off the side${worst ? `: ${label(worst)}` : ""}`);
  }
  const top = [...document.querySelectorAll('[role="dialog"]')].pop();
  const inside = top ?? document.body;
  for (const e of inside.querySelectorAll("button, h1, h2, h3, p, dt, dd, label, td, th, .badge, .btn, .pill")) {
    if (!e.checkVisibility({ opacityProperty: true }) || e.closest(".sr-only, [aria-hidden=true], .leaving") || (e.closest("thead")?.getBoundingClientRect().width ?? 9) < 2) continue;
    const s = getComputedStyle(e);
    if (s.display === "inline" || s.textOverflow === "ellipsis" || s.position === "absolute" || e.querySelector(":scope > .count")) continue;
    if (s.overflowX !== "auto" && e.scrollWidth > e.clientWidth + 2 && e.clientWidth > 0) out.push(`words cut or spilling: ${label(e)}`);
  }
  if (phone)
    for (const e of inside.querySelectorAll('button, a[href], input:not([type="hidden"]), select, summary, [role="button"]')) {
      if (!e.checkVisibility({ opacityProperty: true }) || e.closest(".sr-only, .leaving") || e.disabled) continue;
      const r = (e.matches('input[type="checkbox"], input[type="radio"], input[type="file"]') ? (e.closest("label") ?? e) : e).getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      // A link inside a sentence is read, then tapped; the rule is for controls that stand alone.
      const alone = !(e.matches("a, .linkish, .link-btn, .inline-link, .link") && [...(e.parentElement?.childNodes ?? [])].some((n) => n.nodeType === 3 && n.data.trim()));
      if (alone && (r.height < 32 || r.width < 32)) out.push(`too small for a thumb, ${Math.round(r.width)}x${Math.round(r.height)}: ${label(e)}`);
    }
  const menu = document.querySelector(".pill-nav");
  if (menu?.checkVisibility() && !top) {
    const was = scrollY;
    scrollTo(0, document.documentElement.scrollHeight);
    const m = menu.getBoundingClientRect();
    const last = [...document.querySelectorAll(".main button, .main a, .main p, .main li")].filter((e) => e.checkVisibility()).map((e) => e.getBoundingClientRect().bottom);
    if (last.length && Math.max(...last) > m.top) out.push(`the menu covers the end of the page by ${Math.round(Math.max(...last) - m.top)}px`);
    scrollTo(0, was);
  }
  const ids = [...document.querySelectorAll("[id]")].map((e) => e.id);
  for (const id of new Set(ids.filter((x, i) => ids.indexOf(x) !== i))) out.push(`two things share the name "${id}"`);
  return out;
}

const note = (where, what) => {
  const at = found.get(what) ?? new Set();
  at.add(where);
  found.set(what, at);
};

/** Looks at the screen as it stands, then puts the window back as it was. */
export async function usable(page, where, { dark = true, skip = [] } = {}) {
  const was = page.viewportSize();
  if (!was || page.isClosed()) return;
  screens++;
  const y = await page.evaluate(() => scrollY);
  const scheme = (await page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches)) ? "dark" : "light";
  const other = scheme === "dark" ? "light" : "dark";
  const axe = async (at) => {
    if (!(await page.evaluate(() => !!window.axe))) await page.evaluate(AXE);
    const bad = await page.evaluate(
      async (skip) =>
        (await window.axe.run(document, { runOnly: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa", "best-practice"], rules: Object.fromEntries(["region", ...skip].map((r) => [r, { enabled: false }])), resultTypes: ["violations"] })).violations.flatMap((v) =>
          v.nodes.map((n) => `${v.id}: ${n.target.join(" ")} ${v.id === "color-contrast" ? `${n.any[0]?.data?.fgColor} on ${n.any[0]?.data?.bgColor}, ${n.any[0]?.data?.contrastRatio}` : n.html.slice(0, 90)}`),
        ),
      skip,
    );
    for (const b of bad) note(`${where} (${at})`, b);
  };
  for (const [width, height] of WIDTHS) {
    await page.setViewportSize({ width, height });
    await settle(page);
    for (const x of await page.evaluate(layout, width < 500)) note(`${where} (${width})`, x);
    if (width === 390 || width === 1280) await axe(`${width}`);
    if (width === 390 && dark) {
      await page.emulateMedia({ colorScheme: other });
      await settle(page);
      await axe(other);
      await page.emulateMedia({ colorScheme: scheme });
    }
  }
  await page.setViewportSize(was);
  await settle(page);
  await page.evaluate((y) => scrollTo(0, y), y);
}

/** Everything found, once each, with where it was seen. Empty means every screen passed. */
export function usability() {
  return { screens, problems: [...found].map(([what, at]) => `${what}\n      at ${[...at].slice(0, 3).join(", ")}${at.size > 3 ? ` and ${at.size - 3} more` : ""}`) };
}
