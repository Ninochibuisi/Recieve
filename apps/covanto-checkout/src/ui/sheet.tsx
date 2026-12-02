import type { ReactNode } from "react";
import type { SessionView } from "../api";
import { ShieldIcon } from "./primitives";

/** Who is being paid, as a pill, with the verified web address under it. */
export function ToPill({ session }: { session: SessionView }) {
  return (
    <div className="to">
      <div className="to-row">
        <span className="to-label">To</span>
        <span className="to-pill">
          <span className="to-mark" aria-hidden="true">
            {session.merchantName.slice(0, 1)}
          </span>
          <span className="to-name">{session.merchantName}</span>
        </span>
      </div>
      <span className="to-domain merchant-domain">
        <ShieldIcon /> {session.merchantDomain}
      </span>
    </div>
  );
}

export type Row = { label: ReactNode; value: ReactNode; strong?: boolean; tone?: "low" | undefined };

/** Label on the left, value on the right; the last row can be the total. */
export function Breakdown({ rows, className = "" }: { rows: (Row | false | null | undefined)[]; className?: string }) {
  return (
    <dl className={`breakdown ${className}`}>
      {rows.filter((r): r is Row => !!r).map((r, i) => (
        <div key={i} className={`${r.strong ? "total" : ""} ${r.tone ?? ""}`}>
          <dt>{r.label}</dt>
          <dd>{r.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Large ring for confirmations. */
export function BigRing({ frac, children }: { frac: number; children: ReactNode }) {
  const r = 52;
  const c = 2 * Math.PI * r;
  const f = Math.max(0, Math.min(1, frac));
  return (
    <div className="big-ring">
      <svg viewBox="0 0 120 120" width="120" height="120" aria-hidden="true">
        <circle cx="60" cy="60" r={r} className="big-ring-track" />
        <circle cx="60" cy="60" r={r} className="big-ring-fill" strokeDasharray={c} strokeDashoffset={c * (1 - f)} transform="rotate(-90 60 60)" />
      </svg>
      <div className="big-ring-in">{children}</div>
    </div>
  );
}
