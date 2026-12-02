import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ApiError } from "./api";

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
  live: { label: "Live", tone: "ok" },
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

export function Button({ kind = "soft", busy, children, ...rest }: { kind?: "black" | "soft" | "ghost" | "danger"; busy?: boolean } & React.ButtonHTMLAttributes<HTMLButtonElement>) {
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
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    ref.current?.querySelector<HTMLElement>("input, button:not(.dialog-x)")?.focus();
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose?.();
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("keydown", key);
      prev?.focus();
    };
  }, [onClose]);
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

/** Asks for a fresh authenticator code, runs the action with it, and keeps asking on a wrong code. */
type StepUpRequest = { title: string; detail?: ReactNode; confirm: string; danger?: boolean; run: (code: string) => Promise<void> };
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
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (c = code) => {
    if (!/^\d{6}$/.test(c) || busy) return;
    setBusy(true);
    setError(null);
    try {
      await req.run(c);
      close();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Something went wrong.");
      setCode("");
      setBusy(false);
    }
  };
  return (
    <Dialog title={req.title} onClose={busy ? undefined : close}>
      {req.detail ? <div className="dialog-body">{req.detail}</div> : null}
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field label="Code from your authenticator app" error={error}>
          {(id, d) => (
            <input
              id={id}
              aria-describedby={d}
              className="input code-input num"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={code}
              onChange={(e) => {
                const v = e.target.value.replace(/\D/g, "").slice(0, 6);
                setCode(v);
                if (v.length === 6) void submit(v);
              }}
            />
          )}
        </Field>
        <div className="row end">
          <Button type="button" onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button kind={req.danger ? "danger" : "black"} busy={busy} disabled={code.length !== 6}>
            {req.confirm}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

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
    <div className="empty">
      <p className="empty-title">{title}</p>
      {children ? <div className="muted small">{children}</div> : null}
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
