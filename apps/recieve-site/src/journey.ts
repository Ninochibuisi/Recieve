/**
 * The payment journey: as each step reaches the reading line, the checkout
 * card beside it shows that moment, and a rail fills with the reader's progress.
 * Without script the steps all read in full and the card shows the result.
 */
export function journey(section: HTMLElement, reduced: boolean) {
  const steps = Array.from(section.querySelectorAll<HTMLElement>("[data-step]"));
  const list = section.querySelector<HTMLElement>(".j-steps");
  const blocks = section.querySelector<HTMLElement>("[data-blocks]");
  if (!steps.length || !list) return;

  let active = "";
  const show = (n: string) => {
    if (n === active) return;
    active = n;
    section.dataset.active = n;
    for (const s of steps) s.classList.toggle("on", s.dataset.step === n);
    if (n === "3" && blocks) countBlocks(blocks, reduced);
  };

  // The reading line sits mid-screen beside the card; on narrow screens the
  // card holds the top, so the line drops into the space under it.
  const narrow = window.matchMedia("(max-width: 1080px)");
  let io: IntersectionObserver | undefined;
  const watch = () => {
    io?.disconnect();
    io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) if (e.isIntersecting) show((e.target as HTMLElement).dataset.step ?? "1");
      },
      { rootMargin: narrow.matches ? "-70% 0px -25% 0px" : "-45% 0px -50% 0px" },
    );
    for (const s of steps) io.observe(s);
  };
  watch();
  narrow.addEventListener("change", watch);
  show("1");

  let ticking = false;
  const progress = () => {
    ticking = false;
    const r = list.getBoundingClientRect();
    const line = window.innerHeight * (narrow.matches ? 0.72 : 0.5);
    const p = Math.min(1, Math.max(0, (line - r.top) / r.height));
    list.style.setProperty("--p", p.toFixed(3));
  };
  window.addEventListener(
    "scroll",
    () => {
      if (!ticking) (ticking = true), requestAnimationFrame(progress);
    },
    { passive: true },
  );
  progress();
}

/** Confirmations count up to final once, as the network would report them. */
function countBlocks(el: HTMLElement, reduced: boolean) {
  const to = 64;
  if (reduced) return void (el.textContent = String(to));
  const start = performance.now();
  const tick = (t: number) => {
    const p = Math.min(1, (t - start) / 1200);
    el.textContent = String(Math.round(to * (1 - Math.pow(1 - p, 3))));
    if (p < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
