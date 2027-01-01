import { t } from "../i18n";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { CoinMark, chainMark, hasMark } from "./coins";
import { haptic, useToast } from "./feedback";
import { writeClipboard } from "./write-clipboard";

/* ---------- buttons ---------- */

export type ButtonState = "idle" | "busy" | "done";

/**
 * The money button: the glossy black pill, the one primary action on a
 * screen. Shows a spinner and a status line while busy, and a check when
 * done, so a press is never met with silence.
 */
export function PayButton({
  children,
  onClick,
  state = "idle",
  busyLabel,
  doneLabel,
  variant = "black",
  disabled,
  type = "button",
  href,
}: {
  children: ReactNode;
  onClick?: () => void;
  state?: ButtonState;
  busyLabel?: string;
  doneLabel?: string;
  variant?: "black" | "soft";
  disabled?: boolean;
  type?: "button" | "submit";
  href?: string;
}) {
  const content = (
    <>
      {state === "busy" && <span className="btn-spinner" aria-hidden="true" />}
      {state === "done" && <CheckIcon size={18} />}
      <span>{state === "busy" ? (busyLabel ?? children) : state === "done" ? (doneLabel ?? children) : children}</span>
    </>
  );
  const cls = `btn btn-${variant} btn-lg btn-block ${state !== "idle" ? `is-${state}` : ""}`;
  if (href) {
    return (
      <a className={cls} href={href} onClick={() => haptic("tap")}>
        {content}
      </a>
    );
  }
  return (
    <button
      type={type}
      className={cls}
      disabled={disabled || state !== "idle"}
      aria-busy={state === "busy"}
      onClick={() => {
        haptic("tap");
        onClick?.();
      }}
    >
      {content}
    </button>
  );
}

/* ---------- copy ---------- */

export function useCopy() {
  const notify = useToast();
  const [copied, setCopied] = useState<string | null>(null);
  const copy = async (label: string, text: string, hint?: string) => {
    if (await writeClipboard(text)) {
      setCopied(label);
      notify("success", t("{label} copied", { label }), hint);
      setTimeout(() => setCopied((c) => (c === label ? null : c)), 1800);
    } else {
      notify("warn", t("Couldn't copy"), t("Press and hold the text to copy it by hand."));
    }
  };
  return { copied, copy };
}

export function CopyChip({ copied, onClick, label }: { copied: boolean; onClick: () => void; label: string }) {
  return (
    <button className={`chip-btn ${copied ? "on" : ""}`} onClick={onClick} aria-label={t("Copy {label}", { label: label.toLowerCase() })}>
      {copied ? <CheckIcon size={14} /> : <CopyIcon />}
      {copied ? t("Copied") : t("Copy")}
    </button>
  );
}

/**
 * An address shown in groups of four with the first two and last two
 * groups emphasised (more than the shared prefix, so the check means something). Clipboard malware and address poisoning swap the middle and
 * keep the ends, so we ask people to compare the whole thing, ends first.
 */
export function AddressBlock({ address }: { address: string }) {
  const groups = useMemo(() => {
    const out: string[] = [];
    for (let i = 0; i < address.length; i += 4) out.push(address.slice(i, i + 4));
    return out;
  }, [address]);
  return (
    <span className="addr" aria-label={address}>
      {groups.map((g, i) => (
        <span key={i} className={`addr-g ${i < 2 || i >= groups.length - 2 ? "addr-key" : ""}`}>
          {g}
        </span>
      ))}
    </span>
  );
}

/* ---------- time ---------- */

export function useNow(intervalMs = 1000, active = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs, active]);
  return now;
}

export const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.max(0, s) % 60).padStart(2, "0")}`;

export function humanEta(seconds: number): string {
  if (seconds <= 5) return t("a few seconds");
  if (seconds < 60) return t("about {seconds} seconds", { seconds: Math.ceil(seconds / 5) * 5 });
  const m = Math.round(seconds / 60);
  return m === 1 ? t("about a minute") : t("about {m} minutes", { m });
}

/** Ring that drains as a price hold runs out. */
export function CountdownRing({ total, left }: { total: number; left: number }) {
  const r = 9;
  const c = 2 * Math.PI * r;
  const frac = total > 0 ? Math.max(0, Math.min(1, left / total)) : 0;
  return (
    <svg className={`ring ${left <= 10 ? "low" : ""}`} viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
      <circle cx="12" cy="12" r={r} className="ring-track" />
      <circle cx="12" cy="12" r={r} className="ring-fill" strokeDasharray={c} strokeDashoffset={c * (1 - frac)} transform="rotate(-90 12 12)" />
    </svg>
  );
}

/* ---------- glyphs ---------- */

const hue = (s: string) => {
  let h = 0;
  for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
};
const FIXED_HUE: Record<string, number> = { USDC: 214, USDT: 162, ETH: 232, WETH: 232, BTC: 33, WBTC: 33, cbBTC: 222, SOL: 275, BNB: 45, TRX: 355, POL: 268, AVAX: 2, LTC: 210, DOGE: 48, ARB: 205, OP: 355, DAI: 40 };

export function TokenGlyph({ symbol, chain, size = 36 }: { symbol: string; chain?: string; size?: number }) {
  if (hasMark(symbol))
    return (
      <span className="glyph has-mark" style={{ width: size, height: size }} aria-hidden="true">
        <CoinMark symbol={symbol} size={size} />
        {chain && <NetworkDot chain={chain} />}
      </span>
    );
  const h = FIXED_HUE[symbol] ?? hue(symbol);
  const letter = symbol.replace(/^(W|cb)(?=[A-Z]{3})/, "").slice(0, 1);
  return (
    <span className="glyph" style={{ ["--h" as string]: h, width: size, height: size, fontSize: size * 0.4 }} aria-hidden="true">
      {letter}
      {chain && <NetworkDot chain={chain} />}
    </span>
  );
}

const CHAIN_HUE: Record<string, number> = { ethereum: 232, arbitrum: 205, base: 220, optimism: 355, polygon: 268, bsc: 45, avalanche: 2, unichain: 320, tron: 355, solana: 275, bitcoin: 33, litecoin: 210, dogecoin: 48 };
export function NetworkDot({ chain }: { chain: string }) {
  const mark = chainMark(chain);
  if (mark)
    return (
      <span className="net-dot has-mark">
        <CoinMark symbol={mark} size={14} />
      </span>
    );
  return <span className="net-dot" style={{ ["--h" as string]: CHAIN_HUE[chain] ?? 200 }} />;
}

/* ---------- icons ---------- */

export const CheckIcon = ({ size = 16 }: { size?: number }) => (
  <svg viewBox="0 0 20 20" width={size} height={size} aria-hidden="true">
    <path d="M4.5 10.5 8.5 14.5 15.5 6" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
export const CopyIcon = () => (
  <svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true">
    <rect x="7" y="7" width="9" height="9" rx="2" fill="none" stroke="currentColor" strokeWidth="1.7" />
    <path d="M13 4.5H6a1.5 1.5 0 0 0-1.5 1.5v7" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
  </svg>
);
export const BackIcon = () => (
  <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
    <path d="M16 10H4.5M9 5 4 10l5 5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
export const CloseIcon = () => (
  <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
    <path d="M5 5l10 10M15 5 5 15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
  </svg>
);
export const SearchIcon = () => (
  <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
    <circle cx="9" cy="9" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.7" />
    <path d="m13.2 13.2 3.3 3.3" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
  </svg>
);
export const ShieldIcon = ({ size = 12 }: { size?: number }) => (
  <svg viewBox="0 0 16 16" width={size} height={size} aria-hidden="true">
    <path d="M8 1.5 2.8 3.4v4.1c0 3.1 2.2 5.6 5.2 6.9 3-1.3 5.2-3.8 5.2-6.9V3.4L8 1.5Z" fill="currentColor" />
    <path d="m5.6 8 1.7 1.7L10.6 6.4" fill="none" stroke="var(--card)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
export const LockIcon = () => (
  <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
    <rect x="3" y="7" width="10" height="7" rx="2" fill="currentColor" />
    <path d="M5.5 7V5.2a2.5 2.5 0 0 1 5 0V7" fill="none" stroke="currentColor" strokeWidth="1.6" />
  </svg>
);
export const BankIcon = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 9.5 12 4l9 5.5M5 10v8M9.7 10v8M14.3 10v8M19 10v8M3 20h18" />
  </svg>
);
export const CardIcon = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="2.5" y="5" width="19" height="14" rx="3" />
    <path d="M2.5 10h19M6.5 15h4" />
  </svg>
);
export const WalletIcon = () => (
  <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
    <rect x="2.5" y="5" width="15" height="11" rx="2.5" fill="none" stroke="currentColor" strokeWidth="1.7" />
    <path d="M13 10.5h4.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    <path d="M4.5 5V4.5a1.5 1.5 0 0 1 1.9-1.4l7.6 1.9" fill="none" stroke="currentColor" strokeWidth="1.7" />
  </svg>
);
export const QrIcon = () => (
  <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
    <path d="M3 3h5v5H3zM12 3h5v5h-5zM3 12h5v5H3z" fill="none" stroke="currentColor" strokeWidth="1.6" />
    <path d="M12 12h2v2h-2zM15 15h2v2h-2zM12 16h1M16 12h1" stroke="currentColor" strokeWidth="1.6" />
  </svg>
);
export const Chevron = () => (
  <svg className="chev" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
    <path d="M7.5 4.5 13 10l-5.5 5.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

/** Always one tap away, never in the way. */
export function ReportLink({ onReport, label }: { onReport: () => void; label?: string }) {
  return (
    <button className="link-btn report-link" onClick={onReport}>
      {label ?? t("Something wrong? Tell us")}
    </button>
  );
}
