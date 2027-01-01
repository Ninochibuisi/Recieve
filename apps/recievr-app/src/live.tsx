/** What happens now, as it happens: a sale slides in the moment it's paid, and the numbers on screen follow. */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, type Sale } from "./api";
import { site } from "./site";

const usd = (cents: number) => (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });

const SALE = "recievr:sale";
const calm = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

/** Runs `then` whenever a sale lands. */
export function useSales(then: () => void): void {
  const f = useRef(then);
  f.current = then;
  useEffect(() => {
    const on = () => f.current();
    window.addEventListener(SALE, on);
    return () => window.removeEventListener(SALE, on);
  }, []);
}

/** A number that runs to its new value instead of jumping. */
export function Rolling({ value, show = String }: { value: number; show?: (n: number) => ReactNode }) {
  const [at, setAt] = useState(value);
  const from = useRef(value);
  useEffect(() => {
    if (from.current === value) return;
    if (calm()) {
      from.current = value;
      return setAt(value);
    }
    const [a, t0] = [from.current, performance.now()];
    let frame = 0;
    const step = (t: number) => {
      const k = Math.min(1, (t - t0) / 700);
      const v = k === 1 ? value : Math.round(a + (value - a) * (1 - (1 - k) ** 3));
      from.current = v;
      setAt(v);
      if (k < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [value]);
  return <span className="num">{show(at)}</span>;
}

/** Asks every few seconds while the page is in view. Sales from before it was opened aren't news. */
export function LiveSales({ org, onLook }: { org: string; /** Payments that need a person, whenever that changes. */ onLook: (l: (Omit<Sale, "at"> & { state: string })[]) => void }) {
  const tell = useRef(onLook);
  tell.current = onLook;
  const [shown, setShown] = useState<Sale[]>([]);
  useEffect(() => {
    let seen: Set<string> | null = null;
    let looked = "";
    let stop = false;
    // Switching to test mode changes which server is asked before this page is gone.
    const mode = site.mode;
    const look = async () => {
      if (document.visibilityState !== "visible" || site.mode !== mode) return;
      const r = await api.pulse(org).catch(() => null);
      if (!r || stop) return;
      const now = r.look.map((x) => `${x.id}${x.state}`).join();
      if (now !== looked) tell.current(r.look);
      looked = now;
      const fresh = seen ? r.paid.filter((x) => !seen!.has(x.id)) : [];
      seen = new Set([...(seen ?? []), ...r.paid.map((x) => x.id)]);
      if (!fresh.length) return;
      window.dispatchEvent(new Event(SALE));
      navigator.vibrate?.(30);
      setShown((s) => [...fresh, ...s].slice(0, 3));
      setTimeout(() => setShown((s) => s.filter((x) => !fresh.includes(x))), 7_000);
    };
    void look();
    const t = setInterval(() => void look(), 5_000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [org]);
  return (
    <div className="sales" role="status" aria-live="polite">
      {shown.map((s) => (
        <a key={s.id} className="sale" href={`#/payments/${s.project}/${s.id}`} onClick={() => setShown((l) => l.filter((x) => x.id !== s.id))}>
          <span className="sale-dot" aria-hidden />
          <span className="grow">
            <span className="strong">{usd(s.amountCents)} received</span>
            <span className="muted small sale-for">{s.reference}</span>
          </span>
        </a>
      ))}
    </div>
  );
}
