import { t } from "../i18n";
import { useLayoutEffect, useRef, type ReactNode } from "react";
import { sheet } from "../../../../brand/move";
import { ART_BOX, art, ownFinish } from "../../../../brand/pass";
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

/** Keeps a sheet's keyboard, its pull down and its way out the same everywhere. */
export function useSheet<T extends HTMLElement>(onClose: () => void) {
  const box = useRef<T>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => (box.current ? sheet(box.current, () => close.current()) : undefined), []);
  return box;
}

/** The card the amount is on: the shop's own colour if it has one, and its own blocks. */
export function PayCard({ session, className = "", children }: { session: SessionView; className?: string; children: ReactNode }) {
  const f = ownFinish(session.brandColor) ?? { className: "pass" };
  return (
    <div {...f} className={`hero ${f.className} ${className}`} data-thing="amount">
      <svg className="pass-art" viewBox={ART_BOX} preserveAspectRatio="xMaxYMid slice" fill="currentColor" aria-hidden="true">
        {art(session.merchantName).map((b) => (
          <rect key={`${b.x}.${b.y}`} {...b} width="20" height="20" rx="5" />
        ))}
      </svg>
      {children}
    </div>
  );
}
