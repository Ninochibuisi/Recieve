import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ART_BOX, art } from "../../../brand/pass";
import { sheet } from "../../../brand/move";
import { api, ApiError } from "./api";

/* ---------- formatting ---------- */

export const money = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const units = (base: string, decimals = 6) => {
  const n = BigInt(base);
  const whole = n / 10n ** BigInt(decimals);
  const frac = (n % 10n ** BigInt(decimals)).toString().padStart(decimals, "0").slice(0, 2);
  return `${whole.toLocaleString("en-US")}.${frac}`;
};
export function ago(iso: string | number | null | undefined): string {
  if (iso === null || iso === undefined) return "never";
  const t = typeof iso === "number" ? iso : new Date(iso).getTime();
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 0) {
    const f = -s;
    if (f < 3600) return `in ${Math.ceil(f / 60)} min`;
    return `in ${Math.ceil(f / 3600)} h`;
  }
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}
export const when = (iso: string) => new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/* ---------- status ---------- */

const STATE: Record<string, { label: string; tone: "ok" | "wait" | "warn" | "bad" | "idle" }> = {
  open: { label: "Not paid yet", tone: "idle" },
  awaiting_payment: { label: "Waiting for payment", tone: "idle" },
  confirming: { label: "Confirming", tone: "wait" },
  paid: { label: "Paid", tone: "ok" },
  converting: { label: "Converting", tone: "wait" },
  forwarding: { label: "Sending to you", tone: "wait" },
  settled: { label: "Settled", tone: "ok" },
  underpaid: { label: "Underpaid", tone: "warn" },
  expired: { label: "Expired", tone: "idle" },
  held: { label: "Held for review", tone: "bad" },
  refunded: { label: "Refunded", tone: "idle" },
  failed: { label: "Needs attention", tone: "bad" },
  pending_approval: { label: "Needs approval", tone: "warn" },
  queued: { label: "Queued", tone: "wait" },
  sent: { label: "Sent", tone: "wait" },
  confirmed: { label: "Confirmed", tone: "ok" },
  cancelled: { label: "Cancelled", tone: "idle" },
  pending: { label: "Retrying", tone: "wait" },
  delivered: { label: "Delivered", tone: "ok" },
  dead: { label: "Gave up", tone: "bad" },
  skipped: { label: "Turned off", tone: "idle" },
  live: { label: "Active", tone: "ok" },
  paused: { label: "Paused", tone: "warn" },
};
export function Badge({ state }: { state: string }) {
  const s = STATE[state] ?? { label: state, tone: "idle" as const };
  return <span className={`badge tone-${s.tone}`}>{s.label}</span>;
}

/** Addresses in groups of four; the first and last groups stand out, because that's what people compare. */
export function Address({ value, short = false }: { value: string; short?: boolean }) {
  const shown = short && value.length > 16 ? `${value.slice(0, 8)}…${value.slice(-6)}` : value;
  if (short) return <span className="mono" title={value}>{shown}</span>;
  // "0x" stands apart, then groups of four, as most wallets show them
  const prefix = value.startsWith("0x") ? "0x" : "";
  const groups = [...(prefix ? [prefix] : []), ...(value.slice(prefix.length).match(/.{1,4}/g) ?? [])];
  return (
    <span className="addr mono" aria-label={value}>
      {groups.map((g, i) => (
        <span key={i} className={i < 2 || i >= groups.length - 2 ? "hl" : undefined}>
          {g}
        </span>
      ))}
    </span>
  );
}

/* ---------- buttons and fields ---------- */

export function Button({ kind = "soft", busy, children, ...rest }: { kind?: "black" | "sun" | "soft" | "ghost" | "danger"; busy?: boolean } & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button {...rest} className={`btn btn-${kind} ${busy ? "is-busy" : ""} ${rest.className ?? ""}`} disabled={rest.disabled || busy} aria-busy={busy || undefined}>
      {busy ? <span className="spinner" aria-hidden /> : null}
      <span>{children}</span>
    </button>
  );
}

export function Field({ label, hint, error, children }: { label: string; hint?: ReactNode; error?: string | null; children: (id: string, describedBy: string | undefined) => ReactNode }) {
  const id = useId();
  const d = hint || error ? `${id}-d` : undefined;
  return (
    <div className={`field ${error ? "has-error" : ""}`}>
      <label htmlFor={id}>{label}</label>
      {children(id, d)}
      {error ? (
        <p id={d} className="field-error" role="alert">
          {error}
        </p>
      ) : hint ? (
        <p id={d} className="field-hint">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const [done, setDone] = useState(false);
  const toast = useToast();
  return (
    <Button
      kind="soft"
      className="btn-sm"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setDone(true);
          setTimeout(() => setDone(false), 1800);
        } catch {
          toast("Couldn't copy. Select the text and copy it by hand.", "bad");
        }
      }}
    >
      {done ? "Copied" : label}
    </Button>
  );
}

/* ---------- toasts ---------- */

type Toast = { id: number; text: string; tone: "ok" | "bad" };
const ToastCtx = createContext<(text: string, tone?: "ok" | "bad") => void>(() => {});
export const useToast = () => useContext(ToastCtx);
export function Toasts({ children }: { children: ReactNode }) {
  const [list, setList] = useState<Toast[]>([]);
  const push = useCallback((text: string, tone: "ok" | "bad" = "ok") => {
    const id = Date.now() + Math.random();
    setList((l) => [...l.slice(-2), { id, text, tone }]);
    setTimeout(() => setList((l) => l.filter((t) => t.id !== id)), 4200);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {list.map((t) => (
          <div key={t.id} className={`toast tone-${t.tone}`}>
            {t.text}
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

/* ---------- dialogs ---------- */

export function Dialog({ title, children, onClose, wide }: { title: string; children: ReactNode; onClose?: (() => void) | undefined; wide?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => (ref.current ? sheet(ref.current, () => close.current?.()) : undefined), []);
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose?.()}>
      <div className={`dialog ${wide ? "wide" : ""}`} role="dialog" aria-modal="true" aria-label={title} ref={ref}>
        <div className="dialog-head">
          <h2 className="h2">{title}</h2>
          {onClose ? (
            <button className="dialog-x" onClick={onClose} aria-label="Close">
              ×
            </button>
          ) : null}
        </div>
        {children}
      </div>
    </div>
  );
}

/**
 * Asks for a fresh passkey touch, then runs the change with the single-use
 * proof it earns. Nothing is sent until the owner confirms on their device.
 */
type StepUpRequest = { title: string; detail?: ReactNode; confirm: string; danger?: boolean; run: (proof: string) => Promise<void> };
const StepUpCtx = createContext<(r: StepUpRequest) => void>(() => {});
export const useStepUp = () => useContext(StepUpCtx);

export function StepUpHost({ children }: { children: ReactNode }) {
  const [req, setReq] = useState<StepUpRequest | null>(null);
  return (
    <StepUpCtx.Provider value={setReq}>
      {children}
      {req ? <StepUpDialog req={req} close={() => setReq(null)} /> : null}
    </StepUpCtx.Provider>
  );
}

function StepUpDialog({ req, close }: { req: StepUpRequest; close: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const go = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const proof = await api.stepUp();
      await req.run(proof);
      close();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Something went wrong.");
      setBusy(false);
    }
  };
  return (
    <Dialog title={req.title} onClose={busy ? undefined : close}>
      {req.detail ? <div className="dialog-body">{req.detail}</div> : null}
      <div className="row" style={{ gap: 14 }}>
        <span className={`key-art ${busy ? "wait" : ""}`} style={{ width: 44, height: 44, boxShadow: "0 0 0 6px var(--sun-soft)" }}>
          {Icon.key}
        </span>
        <p className="muted small grow">Confirm with your passkey: Face ID, fingerprint, your device PIN or a security key.</p>
      </div>
      {error ? (
        <p className="field-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="row end">
        <Button type="button" onClick={close} disabled={busy}>
          Cancel
        </Button>
        <Button kind={req.danger ? "danger" : "black"} busy={busy} onClick={() => void go()} autoFocus>
          {req.confirm}
        </Button>
      </div>
    </Dialog>
  );
}

/* ---------- icons (one stroke family) ---------- */

const s = { width: 20, height: 20, viewBox: "0 0 20 20", fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true };
export const Icon = {
  more: <svg {...s}><path d="M4 10h.01M10 10h.01M16 10h.01" strokeWidth="2.6" strokeLinecap="round" /></svg>,
  home: <svg {...s}><path d="M3.5 9 10 3.5 16.5 9v7a1 1 0 0 1-1 1h-3v-4.5h-5V17h-3a1 1 0 0 1-1-1Z" /></svg>,
  projects: <svg {...s}><rect x="2.5" y="3.5" width="6.5" height="6.5" rx="2" /><rect x="11" y="3.5" width="6.5" height="6.5" rx="2" /><rect x="2.5" y="12" width="6.5" height="5" rx="2" /><rect x="11" y="12" width="6.5" height="5" rx="2" /></svg>,
  activity: <svg {...s}><path d="M2.5 10h3l2-5 4 10 2-5h4" /></svg>,
  shield: <svg {...s}><path d="M10 2.5 16 5v4.5c0 4-2.6 6.8-6 8-3.4-1.2-6-4-6-8V5Z" /><path d="m7.5 10 1.8 1.8L13 8" /></svg>,
  flag: <svg {...s}><path d="M5 17.5V3.5M5 4h9.5l-2 3.5 2 3.5H5" /></svg>,
  people: <svg {...s}><circle cx="7.5" cy="7" r="3" /><path d="M2.5 16.5c0-2.8 2.2-4.5 5-4.5s5 1.7 5 4.5M13 4.3a3 3 0 0 1 0 5.4M14.5 12.3c1.8.5 3 2 3 4.2" /></svg>,
  scales: <svg {...s}><path d="M10 3.5v13M6.5 16.5h7M4 6h12M4 6l-2 5a2.2 2.2 0 0 0 4 0L4 6ZM16 6l-2 5a2.2 2.2 0 0 0 4 0l-2-5Z" /></svg>,
  check: <svg {...s}><rect x="3" y="3" width="14" height="14" rx="4" /><path d="m7 10.2 2.2 2.2L13.5 8" /></svg>,
  business: <svg {...s}><rect x="2.5" y="6" width="15" height="10.5" rx="2" /><path d="M7 6V4.5A1.5 1.5 0 0 1 8.5 3h3A1.5 1.5 0 0 1 13 4.5V6M2.5 10.5h15" /></svg>,
  plus: <svg {...s}><path d="M10 4v12M4 10h12" /></svg>,
  out: <svg {...s}><path d="M8 3.5H5A1.5 1.5 0 0 0 3.5 5v10A1.5 1.5 0 0 0 5 16.5h3M12.5 13.5 16 10l-3.5-3.5M16 10H8" /></svg>,
  key: <svg {...s} width={26} height={26}><circle cx="7" cy="8" r="3.5" /><path d="M9.5 10.5 16.5 17.5M13.5 14.5l2-2M15 16l1.5-1.5" /></svg>,
  device: <svg {...s}><rect x="5.5" y="2.5" width="9" height="15" rx="2.5" /><path d="M9 14.5h2" /></svg>,
};

/** Shows secrets once. Can't be closed until the owner says they've saved them. */
export function SecretReveal({ title, intro, secrets, onDone }: { title: string; intro: ReactNode; secrets: { label: string; value: string; where: string }[]; onDone: () => void }) {
  const [saved, setSaved] = useState(false);
  return (
    <Dialog title={title} wide>
      <div className="stack">
        <div className="notice tone-warn">{intro}</div>
        {secrets.map((s) => (
          <div key={s.label} className="secret">
            <div className="secret-head">
              <span className="label">{s.label}</span>
              <CopyButton value={s.value} />
            </div>
            <code className="secret-value mono">{s.value}</code>
            <p className="field-hint">{s.where}</p>
          </div>
        ))}
        <label className="check">
          <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
          <span>I've saved {secrets.length > 1 ? "these" : "this"} somewhere safe. {secrets.length > 1 ? "They" : "It"} won't be shown again.</span>
        </label>
        <div className="row end">
          <Button kind="black" disabled={!saved} onClick={onDone}>
            Done
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="nothing">
      <span className="nothing-mark" aria-hidden>
        {Array.from({ length: 15 }, (_, i) => (
          <i key={i} />
        ))}
      </span>
      <p className="nothing-title">{title.replace(/\.$/, "")}</p>
      {children ? <div className="small">{children}</div> : null}
    </div>
  );
}

/** A page on its way, in outline. */
export function Loading() {
  return (
    <div className="page loading" aria-busy="true">
      <span className="ghost" style={{ width: 170, height: 34 }} />
      <span className="ghost" style={{ height: 120, borderRadius: 26 }} />
      <span className="ghost" style={{ height: 260, borderRadius: 26 }} />
    </div>
  );
}

export function useLoad<T>(load: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      setData(await load());
      setError(null);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Couldn't load this.");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => {
    void reload();
    const t = setInterval(() => document.visibilityState === "visible" && void reload(), 15_000);
    return () => clearInterval(t);
  }, [reload]);
  return { data, error, reload };
}

export const Art = ({ id }: { id: string }) => (
  <svg className="pass-art" viewBox={ART_BOX} preserveAspectRatio="xMaxYMid slice" fill="currentColor" aria-hidden="true">
    {art(id).map((b) => (
      <rect key={`${b.x}.${b.y}`} {...b} width="20" height="20" rx="5" />
    ))}
  </svg>
);
