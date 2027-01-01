/**
 * How things move, in every app. The look of each movement is in look.css; this decides which one it is.
 *
 * A page changes in one of three ways: across (another page of the same rank), in (a thing opens into its own page) and
 * back. When the thing that was tapped is on both pages, it grows into its page and shrinks back to its place.
 * People who ask for less motion, and browsers that can't, get the plain change at once.
 */
export type Way = "over" | "in" | "back";

const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
let turn = 0;

/** The thing with this name, if it can be seen right now. */
function seen(name: string | null): HTMLElement | null {
  if (!name) return null;
  for (const el of document.querySelectorAll<HTMLElement>(`[data-thing="${CSS.escape(name)}"]`)) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.bottom > 0 && r.top < innerHeight) return el;
  }
  return null;
}

/** Makes the change, moving from the old screen to the new one. `apply` must finish its work before it returns. */
export function move(apply: () => void, way: Way = "over", thing: string | null = null): void {
  if (!document.startViewTransition || document.visibilityState !== "visible" || still()) return apply();
  const mine = ++turn;
  const root = document.documentElement;
  const from = seen(thing);
  let to: HTMLElement | null = null;
  root.dataset.move = way;
  if (from) from.style.viewTransitionName = "thing";
  const t = document.startViewTransition(() => {
    if (from) from.style.viewTransitionName = "";
    apply();
    to = from ? seen(thing) : null;
    if (to) to.style.viewTransitionName = "thing";
  });
  // A second tap cuts the first movement short; that is not an error.
  t.ready.catch(() => undefined);
  t.updateCallbackDone.catch(() => undefined);
  void t.finished
    .catch(() => undefined)
    .then(() => {
      if (to) to.style.viewTransitionName = "";
      if (mine === turn) delete root.dataset.move;
    });
}

/**
 * Follows the address after the #. Going back returns to where the page was scrolled to; anything new starts at the top.
 * `thing` names what a page is about, if it is about one thing. `ready` fetches a page's code before the move, so the
 * old page stays up instead of an empty one.
 */
export function routes(on: { apply: (path: string) => void; thing: (path: string) => string | null; ready?: (path: string) => Promise<unknown> | undefined }): () => void {
  const now = () => location.hash.slice(1) || "/";
  const put = (i: number) => history.replaceState({ ...(history.state as object | null), i }, "");
  const scrolls = new Map<number, number>();
  const paths = new Map<number, string>();
  let here = now();
  let at = (history.state as { i?: number } | null)?.i ?? 0;
  let last = 0;
  history.scrollRestoration = "manual";
  put(at);
  paths.set(at, here);

  const changed = async () => {
    const mine = ++last;
    const path = now();
    scrolls.set(at, window.scrollY);
    const i = (history.state as { i?: number } | null)?.i;
    const known = i !== undefined;
    at = known ? i : at + 1;
    if (!known) put(at);
    paths.set(at, path);
    const y = known ? (scrolls.get(at) ?? 0) : 0;
    const wait = on.ready?.(path);
    if (wait) await Promise.race([wait.catch(() => undefined), new Promise((r) => setTimeout(r, 400))]);
    if (mine !== last) return;
    const a = on.thing(here);
    const b = on.thing(path);
    here = path;
    const show = () => {
      on.apply(path);
      if (a === b && a !== null && !known) return;
      window.scrollTo(0, y);
    };
    if (b !== null && a !== b) move(show, "in", b);
    else if (b === null && a !== null) move(show, "back", a);
    else move(show, "over");
  };
  /** "‹ Payments" is the same as the phone's own back when that's where they came from. */
  const click = (e: MouseEvent) => {
    const a = (e.target as Element).closest?.<HTMLAnchorElement>("a.back");
    if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
    if (paths.get(at - 1)?.split("?")[0] !== a.hash.slice(1)) return;
    e.preventDefault();
    history.back();
  };
  const go = () => void changed();
  window.addEventListener("hashchange", go);
  document.addEventListener("click", click);
  return () => {
    last++;
    window.removeEventListener("hashchange", go);
    document.removeEventListener("click", click);
  };
}

/* ---------- sheets ---------- */

const open: HTMLElement[] = [];
const CAN_FOCUS = 'a[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]';

/**
 * Everything a sheet does besides what's in it: takes the keyboard and gives it back, keeps Tab inside, closes on Escape
 * or a pull down, holds the page behind it still, and slides away instead of vanishing. Returns what to run as it goes.
 */
export function sheet(box: HTMLElement, close: () => void): () => void {
  const scrim = box.parentElement as HTMLElement;
  const before = document.activeElement as HTMLElement | null;
  const root = document.documentElement;
  open.push(box);
  if (open.length === 1) {
    const bar = innerWidth - root.clientWidth;
    root.style.overflow = "hidden";
    if (bar > 0) document.body.style.paddingRight = `${bar}px`;
  }
  box.tabIndex = -1;
  // On a phone a focused field would bring the keyboard up over the sheet before anyone has read it.
  if (!box.contains(before)) ((matchMedia("(pointer: fine)").matches && box.querySelector<HTMLElement>('input:not(:disabled):not([type="hidden"]):not([type="checkbox"]):not([type="radio"])')) || box).focus({ preventScroll: true });

  const key = (e: KeyboardEvent) => {
    if (open[open.length - 1] !== box) return;
    if (e.key === "Escape") return close();
    if (e.key !== "Tab") return;
    const all = [...box.querySelectorAll<HTMLElement>(CAN_FOCUS)].filter((x) => x.getClientRects().length > 0);
    const first = all[0];
    const end = all[all.length - 1];
    if (!first || !end) return e.preventDefault();
    const on = document.activeElement;
    if (!box.contains(on) || (e.shiftKey && (on === first || on === box))) {
      e.preventDefault();
      (e.shiftKey ? end : first).focus();
    } else if (!e.shiftKey && on === end) {
      e.preventDefault();
      first.focus();
    }
  };
  document.addEventListener("keydown", key);

  // Pull it down by its top, as its handle says.
  let from: number | null = null;
  let since = 0;
  const down = (e: PointerEvent) => {
    if (e.pointerType === "mouse" || box.scrollTop > 0 || e.clientY - box.getBoundingClientRect().top > 76 || (e.target as Element).closest("button, a, input, select")) return;
    from = e.clientY;
    since = e.timeStamp;
    box.style.transition = "none";
  };
  // Without this the phone scrolls the page instead, and the pull is cancelled.
  const hold = (e: TouchEvent) => from !== null && e.cancelable && e.preventDefault();
  const pull = (e: PointerEvent) => {
    if (from === null) return;
    box.style.transform = `translateY(${Math.max(0, e.clientY - from)}px)`;
  };
  const up = (e: PointerEvent) => {
    if (from === null) return;
    const far = e.clientY - from;
    const fast = far / Math.max(1, e.timeStamp - since);
    from = null;
    const back = () => {
      box.style.transition = "transform 240ms var(--b-ease)";
      box.style.transform = "";
    };
    if (e.type === "pointerup" && (far > 110 || (far > 30 && fast > 0.6))) {
      close();
      // Something may be keeping it open, such as a payment on its way.
      setTimeout(() => box.isConnected && back(), 60);
    } else back();
  };
  box.addEventListener("pointerdown", down);
  box.addEventListener("touchmove", hold, { passive: false });
  window.addEventListener("pointermove", pull);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", up);

  return () => {
    open.splice(open.indexOf(box), 1);
    if (open.length === 0) {
      root.style.overflow = "";
      document.body.style.paddingRight = "";
    }
    document.removeEventListener("keydown", key);
    box.removeEventListener("pointerdown", down);
    box.removeEventListener("touchmove", hold);
    window.removeEventListener("pointermove", pull);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", up);
    before?.focus?.({ preventScroll: true });
    // A sheet that showed a secret is gone the moment it closes: no copy of it, not even for the way out.
    if (still() || box.querySelector(".secret, .codes, .secret-v, input[type=password]")) return;
    const home = scrim.parentElement;
    const scrolled = box.scrollTop;
    const copy = scrim.cloneNode(true) as HTMLElement;
    queueMicrotask(() => {
      if (scrim.isConnected) return;
      copy.classList.add("leaving");
      copy.inert = true;
      copy.setAttribute("aria-hidden", "true");
      for (const el of copy.querySelectorAll("[id], [role], [data-testid], [aria-label], [placeholder]")) for (const a of ["id", "role", "data-testid", "aria-label", "placeholder"]) el.removeAttribute(a);
      (home?.isConnected ? home : document.body).append(copy);
      (copy.firstElementChild as HTMLElement).scrollTop = scrolled;
      setTimeout(() => copy.remove(), 230);
    });
  };
}
