/**
 * Feedback for every interaction: short toasts for things that happened,
 * a banner while offline, a light tap of haptics on phones, and a live
 * region so screen readers hear the same updates.
 */
import { T, t } from "../i18n";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

export type Tone = "success" | "info" | "warn" | "error";
type Toast = { id: number; tone: Tone; title: string; body?: string | undefined };

type Ctx = { notify: (tone: Tone, title: string, body?: string) => void };
const ToastCtx = createContext<Ctx>({ notify: () => {} });

export function useToast() {
  return useContext(ToastCtx).notify;
}

/** A short vibration on supporting phones. Silent everywhere else. */
export function haptic(kind: "tap" | "success" | "error" = "tap") {
  try {
    const pattern = kind === "success" ? [12, 40, 18] : kind === "error" ? [30, 50, 30] : 8;
    navigator.vibrate?.(pattern);
  } catch {
    /* not supported */
  }
}

export function FeedbackProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [announce, setAnnounce] = useState("");
  const next = useRef(1);

  const notify = useCallback((tone: Tone, title: string, body?: string) => {
    const id = next.current++;
    setToasts((t) => [...t.slice(-1), { id, tone, title, body }]);
    setAnnounce(body ? `${title}. ${body}` : title);
    if (tone === "success") haptic("success");
    if (tone === "error") haptic("error");
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), tone === "error" ? 6000 : 3400);
  }, []);

  const value = useMemo(() => ({ notify }), [notify]);
  return (
    <ToastCtx.Provider value={value}>
      {children}
      <div className="toasts" aria-hidden="true">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.tone}`}>
            <ToneIcon tone={t.tone} />
            <div>
              <div className="toast-title">{t.title}</div>
              {t.body && <div className="toast-body">{t.body}</div>}
            </div>
          </div>
        ))}
      </div>
      <div className="sr-only" role="status" aria-live="polite">
        {announce}
      </div>
    </ToastCtx.Provider>
  );
}

export function useOnline(): boolean {
  const [online, setOnline] = useState(() => (typeof navigator === "undefined" ? true : navigator.onLine));
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);
  return online;
}

export function OfflineBanner() {
  const online = useOnline();
  const notify = useToast();
  const was = useRef(online);
  useEffect(() => {
    if (!was.current && online) notify("success", t("Back online"), t("Picking up where you left off."));
    was.current = online;
  }, [online, notify]);
  if (online) return null;
  return (
    <div className="offline" role="alert"><T k="{dot}You're offline. Your payment is safe, and we'll update this page when you're back." v={{ dot: <span className="offline-dot" aria-hidden="true" /> }} /></div>
  );
}

function ToneIcon({ tone }: { tone: Tone }) {
  const d =
    tone === "success"
      ? "M5 10.5 8.5 14 15 6.5"
      : tone === "error"
        ? "M6.5 6.5l7 7M13.5 6.5l-7 7"
        : tone === "warn"
          ? "M10 5.5v5.5M10 14.2v.1"
          : "M10 9v5M10 5.8v.1";
  return (
    <span className={`toast-icon ${tone}`} aria-hidden="true">
      <svg viewBox="0 0 20 20" width="14" height="14">
        <path d={d} fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  );
}
