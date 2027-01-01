import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { sheet } from "../../../brand/move";
import qrcode from "qrcode-generator";
import { Icon } from "./icons";

/* ---------- buttons and fields ---------- */

type Kind = "light" | "ink" | "soft" | "ghost" | "ghost-ink" | "danger";

export function Button({ kind = "soft", busy, children, ...rest }: { kind?: Kind; busy?: boolean } & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" {...rest} className={`btn btn-${kind} ${busy ? "is-busy" : ""} ${rest.className ?? ""}`} disabled={rest.disabled || busy} aria-busy={busy || undefined}>
      {busy ? <span className="spinner" aria-hidden /> : null}
      <span>{children}</span>
    </button>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: (id: string, describedBy: string | undefined) => ReactNode }) {
  const id = useId();
  const d = hint ? `${id}-d` : undefined;
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children(id, d)}
      {hint ? (
        <p id={d} className="field-hint">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export function Problem({ error }: { error: string | null }) {
  return error ? (
    <div className="notice tone-bad" role="alert">
      {error}
    </div>
  ) : null;
}

export function CopyButton({ value, label = "Copy", kind = "soft" }: { value: string; label?: string; kind?: Kind }) {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");
  return (
    <Button
      kind={kind}
      className="btn-sm"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setState("done");
        } catch {
          setState("failed");
        }
        setTimeout(() => setState("idle"), 1800);
      }}
    >
      {state === "done" ? "Copied" : state === "failed" ? "Select and copy" : label}
    </Button>
  );
}

/** Recovery codes, shown once: in a grid, to copy or save as a file. */
export function CodeSheet({ codes }: { codes: string[] }) {
  const text = `Recievr recovery codes\nEach works once. Keep them away from the devices you sign in with.\n\n${codes.join("\n")}\n`;
  return (
    <div className="codesheet">
      <ol className="codes mono">
        {codes.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ol>
      <div className="row">
        <CopyButton value={text} label="Copy all" kind="ghost-ink" />
        <a className="btn btn-ghost-ink btn-sm" download="recievr-recovery-codes.txt" href={`data:text/plain;charset=utf-8,${encodeURIComponent(text)}`}>
          <span>Save as a file</span>
        </a>
      </div>
    </div>
  );
}

/** A secret shown once, with where it goes. */
export function Secret({ label, value, where }: { label: string; value: string; where: string }) {
  return (
    <div className="secret">
      <div className="row between">
        <span className="label">{label}</span>
        <CopyButton value={value} />
      </div>
      <code className="secret-v mono">{value}</code>
      <p className="field-hint">{where}</p>
    </div>
  );
}

export function Dialog({ title, children, onClose }: { title: string; children: ReactNode; onClose?: () => void }) {
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => (box.current ? sheet(box.current, () => close.current?.()) : undefined), []);
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && !e.currentTarget.querySelector("input, textarea, select") && onClose?.()}>
      <div className="dialog" ref={box} role="dialog" aria-modal="true" aria-labelledby={id}>
        <div className="dialog-head">
          <h2 id={id} className="h2">
            {title}
          </h2>
          {onClose ? (
            <button type="button" className="round round-sm" onClick={onClose} aria-label="Close">
              {Icon.close}
            </button>
          ) : null}
        </div>
        {children}
      </div>
    </div>
  );
}

export const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "never");

/** A QR code drawn as one path, crisp at any size. */
export function Qr({ text, label, size = 180 }: { text: string; label: string; size?: number }) {
  const { d, n } = useMemo(() => {
    const qr = qrcode(0, "M");
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    let d = "";
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
    return { d, n };
  }, [text]);
  return (
    <svg className="qr" width={size} height={size} viewBox={`-2 -2 ${n + 4} ${n + 4}`} role="img" aria-label={label} shapeRendering="crispEdges">
      <rect x="-2" y="-2" width={n + 4} height={n + 4} fill="#fff" />
      <path d={d} fill="#111" />
    </svg>
  );
}
