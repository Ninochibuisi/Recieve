/**
 * Everything the page does with script. The page reads and works without it:
 * the forms post, the questions open, the sections show. Script adds motion,
 * tabs, the copy button, the test checkout on request and the referral code.
 */
import "@fontsource-variable/sora/wght.css";
import "@fontsource-variable/inter/wght.css";
import "@fontsource-variable/manrope/wght.css";
import "@fontsource-variable/jetbrains-mono/wght.css";
import "./styles.css";
import { keepRef } from "./ref";

const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/* Referral code from ?ref=, carried into sign-up and sign-in. */
keepRef(window.location.search, sessionStorage, document);

/* Nav gets a firmer glass once the page moves. */
const nav = document.querySelector<HTMLElement>("[data-nav]");
const onScroll = () => nav?.classList.toggle("scrolled", window.scrollY > 24);
window.addEventListener("scroll", onScroll, { passive: true });
onScroll();

/* Sections settle in as they arrive. */
const io = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      e.target.classList.add("in");
      io.unobserve(e.target);
      const n = e.target.querySelector<HTMLElement>("[data-count]");
      if (n && !reduced) countUp(n, Number(n.dataset.count));
    }
  },
  { rootMargin: "0px 0px -10% 0px", threshold: 0.15 },
);
document.querySelectorAll(".reveal").forEach((el) => io.observe(el));
// Hidden-until-seen only once the observer is watching: if anything above failed, everything stays visible.
document.documentElement.classList.add("js");

function countUp(el: HTMLElement, to: number) {
  const start = performance.now();
  const dur = 2400;
  const tick = (t: number) => {
    const p = Math.min(1, (t - start) / dur);
    el.textContent = String(Math.round(to * (1 - Math.pow(1 - p, 3))));
    if (p < 1) requestAnimationFrame(tick);
  };
  el.textContent = "0";
  requestAnimationFrame(tick);
}

/* Networks scroll past forever: a second, hidden copy closes the loop. */
const track = document.querySelector<HTMLElement>("[data-networks]");
if (track && !reduced) {
  for (const li of Array.from(track.children)) {
    const c = li.cloneNode(true) as HTMLElement;
    c.setAttribute("aria-hidden", "true");
    track.appendChild(c);
  }
}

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
