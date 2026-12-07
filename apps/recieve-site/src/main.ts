/**
 * Everything the page does with script. The page reads and works without it:
 * the forms post, the questions open, the sections show. Script adds one
 * settle per section, tabs, the copy button, the test checkout on request and the referral code.
 */
import "@fontsource-variable/geist/wght.css";
import "@fontsource-variable/geist-mono/wght.css";
import "./styles.css";
import { glyphField, paintScene, paintWord, scene } from "./glyphs";
import { journey } from "./journey";
import { keepRef } from "./ref";

/* Referral code from ?ref=, carried into sign-up and sign-in. */
keepRef(window.location.search, sessionStorage, document);

/* The nav sits on the night scene at the top, and turns to paper once the scene has passed under it. */
const nav = document.querySelector<HTMLElement>("[data-nav]");
const night = document.querySelector<HTMLElement>(".networks");
const onScroll = () => {
  const past = night ? night.getBoundingClientRect().bottom <= 64 : window.scrollY > 24;
  nav?.classList.toggle("ink", !past);
  nav?.classList.toggle("scrolled", past);
};
window.addEventListener("scroll", onScroll, { passive: true });
onScroll();

/* Sections settle in as they arrive. */
const io = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      e.target.classList.add("in");
      io.unobserve(e.target);
    }
  },
  { rootMargin: "0px 0px -10% 0px", threshold: 0.15 },
);
document.querySelectorAll(".reveal").forEach((el) => io.observe(el));
// Hidden-until-seen only once the observer is watching: if anything above failed, everything stays visible.
document.documentElement.classList.add("js");

/* The two moments, drawn in money glyphs once the mono face is in. */
const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const fonts = Promise.all([
  document.fonts.load('500 10px "Geist Mono Variable"'),
  document.fonts.load('500 10px "Geist Variable"'),
]).catch(() => undefined);

const art = document.querySelector<HTMLElement>("[data-art]");
const artCanvas = art?.querySelector<HTMLCanvasElement>("canvas");
if (art && artCanvas) {
  const pins = (["eth", "mid", "usdc"] as const).map((k) => art.querySelector<HTMLElement>(`[data-pin="${k}"]`));
  const place = () => {
    const coins = scene(artCanvas.clientWidth, artCanvas.clientHeight);
    const [eth, , btc] = coins;
    const to = coins[coins.length - 1];
    if (!eth || !btc || !to) return;
    const spots = [
      [eth.x + eth.r, eth.y],
      [(btc.x + to.x - to.r) / 2, to.y + 6],
      [to.x, to.y - to.r],
    ];
    pins.forEach((pin, i) => {
      const [x, y] = spots[i] as number[];
      pin?.style.setProperty("left", `${Math.round(x as number)}px`);
      pin?.style.setProperty("top", `${Math.round(y as number)}px`);
    });
  };
  new ResizeObserver(place).observe(artCanvas);
  void fonts.then(() => {
    art.classList.add("drawn");
    glyphField(artCanvas, paintScene, { cell: window.innerWidth < 760 ? 7 : 9, animate: !reduced, alive: !reduced });
  });
}

const wordCanvas = document.querySelector<HTMLCanvasElement>("[data-word-glyphs]");
if (wordCanvas) {
  void fonts.then(() => {
    wordCanvas.parentElement?.classList.add("drawn");
    glyphField(wordCanvas, paintWord, { cell: window.innerWidth < 760 ? 4 : 6, animate: !reduced, dots: 0 });
  });
}

/* One payment, told as the reader scrolls. */
const journeySection = document.querySelector<HTMLElement>("[data-journey]");
if (journeySection) journey(journeySection, reduced);

/* Code tabs, with arrow keys as the tab pattern expects. */
const win = document.querySelector<HTMLElement>("[data-tabs]");
if (win) {
  const tabs = Array.from(win.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
  const select = (t: HTMLButtonElement, focus = false) => {
    for (const x of tabs) {
      const on = x === t;
      x.setAttribute("aria-selected", String(on));
      x.tabIndex = on ? 0 : -1;
      const pane = document.getElementById(x.getAttribute("aria-controls") ?? "");
      if (pane) pane.hidden = !on;
    }
    if (focus) t.focus();
  };
  tabs.forEach((t, i) => {
    t.addEventListener("click", () => select(t));
    t.addEventListener("keydown", (e) => {
      const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
      if (!d) return;
      e.preventDefault();
      select(tabs[(i + d + tabs.length) % tabs.length] as HTMLButtonElement, true);
    });
  });
  const copy = win.querySelector<HTMLButtonElement>("[data-copy]");
  copy?.addEventListener("click", async () => {
    const pane = win.querySelector<HTMLElement>('[role="tabpanel"]:not([hidden])');
    try {
      await navigator.clipboard.writeText(pane?.innerText ?? "");
      copy.textContent = "Copied";
    } catch {
      copy.textContent = "Select and copy";
    }
    setTimeout(() => (copy.textContent = "Copy"), 1600);
  });
}

/* The test checkout loads only when asked: nothing from another address until then. */
const frame = document.querySelector<HTMLElement>("[data-try]");
frame?.querySelector("[data-try-open]")?.addEventListener("click", () => {
  const tpl = frame.querySelector<HTMLTemplateElement>("[data-try-template]");
  if (!tpl) return;
  frame.replaceChildren(tpl.content.cloneNode(true));
});
