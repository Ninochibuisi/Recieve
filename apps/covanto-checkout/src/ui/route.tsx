/**
 * Covanto's signature: the route from what the customer holds to what the
 * merchant receives, joined by the merge mark. The same element carries the
 * whole story: a preview before paying, a track that fills while the network
 * confirms, and a finished line once the merchant is paid.
 */
import type { ReactNode } from "react";
import { CheckIcon, TokenGlyph } from "./primitives";

/** Two paths merging into one: many coins in, one payout out. */
export function CovantoMark({ size = 20 }: { size?: number }) {
  return (
    <svg className="cv-mark" viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
      <path d="M3.5 5.5c5 0 8.5 3.2 8.5 6.5M3.5 18.5c5 0 8.5-3.2 8.5-6.5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
      <path d="M12 12h8.5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
      <circle cx="20.5" cy="12" r="1.6" fill="currentColor" />
    </svg>
  );
}

export type RoutePhase = "preview" | "signing" | "moving" | "settled";

export function Route({
  phase,
  from,
  to,
  progress = 0,
  note,
}: {
  phase: RoutePhase;
  from: { symbol: string; chain: string; amount: string; network: string; label?: string };
  to: { initial: string; label: string; amount: string; detail: string };
  /** 0 to 1, how far along the network confirmations are. */
  progress?: number;
  note: ReactNode;
}) {
  const pct = phase === "settled" ? 100 : Math.round(Math.max(0, Math.min(1, progress)) * 100);
  return (
    <div className={`route route-${phase}`}>
      <div className="route-node">
        <TokenGlyph symbol={from.symbol} chain={from.chain} size={44} />
        <div className="route-text">
          <div className="route-label">{from.label ?? "You send"}</div>
          <div className="route-amount num">
            {from.amount} <span className="route-unit">{from.symbol}</span>
          </div>
          <div className="route-sub">on {from.network}</div>
        </div>
      </div>

      <div className="route-link">
        <div className="route-track" role={phase === "moving" ? "progressbar" : undefined} aria-valuenow={phase === "moving" ? pct : undefined} aria-valuemin={0} aria-valuemax={100}>
          <span className="route-fill" style={{ height: `${pct}%` }} />
          {(phase === "moving" || phase === "signing") && <span className="route-runner" style={{ top: `${pct}%` }} />}
          <span className="route-merge">
            <CovantoMark size={14} />
          </span>
        </div>
        <div className="route-note">{note}</div>
      </div>

      <div className="route-node">
        <span className="route-dest" aria-hidden="true">
          {phase === "settled" ? <CheckIcon size={20} /> : to.initial}
        </span>
        <div className="route-text">
          <div className="route-label">{to.label}</div>
          <div className="route-amount num">{to.amount}</div>
          <div className="route-sub">{to.detail}</div>
        </div>
      </div>
    </div>
  );
}
