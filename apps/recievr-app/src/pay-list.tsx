/** Payments as people read them: what for, how much, how it stands. Newest first, a heading for each day. */
import type { ReactNode } from "react";
import type { PaymentRow, Project } from "./api";
import { PAYMENT_STATE, usd } from "./words";

export type PayRow = Pick<PaymentRow, "id" | "reference" | "amountCents" | "state" | "createdAt"> & Partial<PaymentRow> & { project: Project };

/** Dollars large, cents quiet. */
export function Money({ cents }: { cents: number }) {
  const v = usd(cents);
  const dot = v.lastIndexOf(".");
  return (
    <span className="money">
      {v.slice(0, dot)}
      <span className="cents">{v.slice(dot)}</span>
    </span>
  );
}

const day = (iso: string) => {
  const d = new Date(iso);
  const today = new Date();
  const days = Math.round((new Date(today.toDateString()).getTime() - new Date(d.toDateString()).getTime()) / 86_400_000);
  return days === 0 ? "Today" : days === 1 ? "Yesterday" : d.toLocaleDateString("en-US", { month: "long", day: "numeric", ...(d.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }) });
};
const time = (iso: string) => new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
export const letters = (s: string) => {
  const w = s.replace(/[^\p{L}\p{N} ]/gu, " ").trim().split(/\s+/);
  return ((w[0]?.[0] ?? "") + (w[1]?.[0] ?? "")).toUpperCase() || "•";
};

export function PayList({ rows, side }: { rows: PayRow[]; /** What else to say where there's room for it. */ side?: (r: PayRow) => ReactNode }) {
  let last = "";
  return (
    <ul className="pays">
      {rows.flatMap((r) => {
        const s = r.refundedCents ? { label: r.refundedCents >= r.amountCents ? "Refunded" : "Part refunded", tone: "idle" } : (PAYMENT_STATE[r.state] ?? { label: r.state.replace(/_/g, " "), tone: "idle" });
        const d = day(r.createdAt);
        const head = d === last ? [] : [<li key={`d${d}`} className="pays-day">{(last = d)}</li>];
        return [
          ...head,
          <li key={r.id}>
            <a className="pay" href={`#/payments/${r.project.id}/${r.id}`} data-thing={r.id}>
              <span className="mark" aria-hidden>
                {letters(r.customer?.name ?? r.reference)}
                <i className={`pip tone-${s.tone}`} />
              </span>
              <span className="pay-main">
                <span className="pay-ref">{r.reference}</span>
                <span className="pay-sub">
                  <span className={`pay-state tone-${s.tone}`}>{s.label}</span>
                  <span>{time(r.createdAt)}</span>
                </span>
              </span>
              {side ? <span className="pay-side">{side(r)}</span> : null}
              <span className={`pay-sum num tone-${s.tone}`}>{usd(r.amountCents)}</span>
            </a>
          </li>,
        ];
      })}
    </ul>
  );
}

/** The list's own shape while it loads, so nothing jumps when it arrives. */
export function PayGhosts({ n = 5 }: { n?: number }) {
  return (
    <ul className="pays" aria-busy="true" aria-label="Loading">
      {Array.from({ length: n }, (_, i) => (
        <li key={i} className="pay">
          <span className="ghost" style={{ width: 44, height: 44, borderRadius: 14 }} />
          <span className="pay-main">
            <span className="ghost" style={{ width: `${58 - i * 6}%`, height: 14 }} />
            <span className="ghost" style={{ width: `${34 - i * 3}%`, height: 11, marginTop: 8 }} />
          </span>
          <span className="ghost" style={{ width: 62, height: 14 }} />
        </li>
      ))}
    </ul>
  );
}

/** Nothing here yet, and the one thing to do about it. */
export function Blank({ title, text, children }: { title: string; text?: string; children?: ReactNode }) {
  return (
    <div className="nothing">
      <span className="nothing-mark" aria-hidden>
        {Array.from({ length: 15 }, (_, i) => (
          <i key={i} />
        ))}
      </span>
      <p className="nothing-title">{title}</p>
      {text ? <p className="small">{text}</p> : null}
      {children ? <div className="nothing-do">{children}</div> : null}
    </div>
  );
}
