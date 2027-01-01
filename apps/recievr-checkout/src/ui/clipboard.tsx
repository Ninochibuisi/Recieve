/**
 * Copying payment details without mistakes.
 *
 * - Copy always works: the async clipboard first, a selection fallback after.
 * - A copy confirms itself: the field turns green and echoes back exactly
 *   what went onto the clipboard, start and end.
 * - The paste check: the customer pastes what they are about to send and we
 *   compare it to what we showed. Clipboard malware swaps the address
 *   between copy and paste; this is where the swap becomes visible.
 */
import { T, t } from "../i18n";
import { useState, type ReactNode } from "react";
import { haptic, useToast } from "./feedback";
import { CheckIcon, CopyIcon } from "./primitives";
import { writeClipboard } from "./write-clipboard";

const ends = (v: string) => (v.length > 14 ? `${v.slice(0, 6)} ... ${v.slice(-6)}` : v);

/**
 * A value the customer copies: the value on top, readable in full, and a
 * full-width copy bar underneath that confirms what went onto the clipboard.
 */
export function CopyField({
  step,
  label,
  value,
  display,
  kind,
  badge,
  onCopied,
  footer,
}: {
  step?: number;
  label: string;
  /** Exactly what goes on the clipboard. */
  value: string;
  display: ReactNode;
  kind: "address" | "amount";
  /** Shown beside the label, e.g. the network. */
  badge?: string;
  onCopied?: () => void;
  footer?: ReactNode;
}) {
  const notify = useToast();
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const copy = async () => {
    const ok = await writeClipboard(value);
    if (ok) {
      haptic("tap");
      setState("copied");
      onCopied?.();
      notify("success", t("{label} copied", { label }), kind === "address" ? t("{value}. Check the start and end after you paste.", { value: ends(value) }) : t("{value}. Paste it as is, without rounding.", { value }));
    } else {
      setState("failed");
      notify("warn", t("Couldn't copy"), t("Press and hold the text to copy it, or scan the QR code instead."));
    }
  };
  return (
    <div className={`copy-field ${kind} ${state}`}>
      <div className="copy-head">
        {step !== undefined && <span className={`step-dot ${state === "copied" ? "done" : ""}`}>{state === "copied" ? <CheckIcon size={12} /> : step}</span>}
        <span className="copy-label">{label}</span>
        {badge && <span className="copy-badge">{badge}</span>}
      </div>
      <div className="copy-card">
        <div className={`copy-value ${kind === "address" ? "mono" : "num"}`}>{display}</div>
        <button className="copy-bar" onClick={copy} aria-label={t("Copy {label}: {value}", { label: label.toLowerCase(), value })}>
          {state === "copied" ? <CheckIcon size={16} /> : <CopyIcon />}
          <span>{state === "copied" ? t("Copied") : t("Copy {label}", { label: label.toLowerCase() })}</span>
          {state === "copied" && (
            <span className="copy-echo" role="status">
              <span className="mono">{ends(value)}</span>
            </span>
          )}
        </button>
      </div>
      {footer}
    </div>
  );
}

export type PasteVerdict = "empty" | "partial" | "match" | "mismatch";

export function comparePasted(expected: string, pasted: string, caseInsensitive: boolean): PasteVerdict {
  const p = pasted.trim();
  if (!p) return "empty";
  const norm = (s: string) => (caseInsensitive ? s.toLowerCase() : s);
  const a = norm(expected);
  const b = norm(p);
  if (a === b) return "match";
  if (a.startsWith(b) && b.length < a.length) return "partial";
  return "mismatch";
}

/** Paste what you're about to send; we say whether it is exactly what we showed. */
export function PasteCheck({ expected, caseInsensitive }: { expected: string; caseInsensitive: boolean }) {
  const notify = useToast();
  const [value, setValue] = useState("");
  const verdict = comparePasted(expected, value, caseInsensitive);
  const onChange = (v: string) => {
    setValue(v);
    const next = comparePasted(expected, v, caseInsensitive);
    if (next === "match") {
      haptic("success");
      notify("success", t("Address matches"), t("It's safe to paste this in your wallet."));
    } else if (next === "mismatch" && v.trim().length >= expected.length - 2) {
      haptic("error");
      notify("error", t("Address doesn't match"), t("Don't send. Scan the QR code instead."));
    }
  };
  return (
    <div className={`paste-check ${verdict}`}>
      <label className="paste-label" htmlFor="paste-check"><T k="Double-check before sending {optional}" v={{ optional: <span className="muted">{t("(optional)")}</span> }} /></label>
      <input
        id="paste-check"
        className="paste-input mono"
        placeholder={t("Paste the address here")}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        spellCheck={false}
        autoComplete="off"
        autoCapitalize="off"
        inputMode="text"
      />
      <div className="paste-result" aria-live="polite">
        {verdict === "match" && (
          <>
            <CheckIcon size={14} /> {t("Exact match. Your clipboard is fine.")}
          </>
        )}
        {verdict === "partial" && t("So far so good. Paste the whole address.")}
        {verdict === "mismatch" && (
          <>{t("This isn't the address shown above. Something on your device may have changed your clipboard. Don't send. Scan the QR code instead.")}</>
        )}
        {verdict === "empty" && t("Paste what you copied. We'll confirm it hasn't been swapped.")}
      </div>
    </div>
  );
}
