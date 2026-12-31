import { t } from "../i18n";
import type { ReactNode } from "react";
import type { SessionView } from "../api";
import { ShieldIcon } from "./primitives";

/** Who is being paid, as a pill, with the verified web address under it. */
export function ToPill({ session }: { session: SessionView }) {
  return (
    <div className="to">
      <div className="to-row">
        <span className="to-label">{t("To")}</span>
        <span className="to-pill">
          <span className="to-mark" aria-hidden="true">
            {session.merchantLogo ? <img src={session.merchantLogo} alt="" /> : session.merchantName.slice(0, 1)}
          </span>
          <span className="to-name">{session.merchantName}</span>
        </span>
      </div>
      {session.merchantDomain ? (
        <span className="to-domain merchant-domain">
          <ShieldIcon /> {session.merchantDomain}
        </span>
      ) : null}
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
