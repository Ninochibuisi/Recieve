/**
 * One shape carries the customer through a payment, so they always know
 * where it stands:
 *
 *   listening   sonar rings: we're watching the network for it
 *   seen        a ring appears: it's on the network
 *   confirming  the ring fills, one confirmation at a time
 *   confirmed   the ring closes, turns green and draws a check
 *
 * The same SVG changes state, so each step flows into the next instead of
 * swapping pictures. With reduced motion it changes without moving.
 */
import { t } from "../i18n";
import { useEffect, useState } from "react";
import { mmss } from "./primitives";

export type OrbPhase = "listening" | "seen" | "confirming" | "confirmed";

const R = 52;
const C = 2 * Math.PI * R;

export function Orb({ phase, frac = 0, size = 132, children }: { phase: OrbPhase; frac?: number; size?: number; children?: React.ReactNode }) {
  const f = phase === "confirmed" ? 1 : phase === "listening" ? 0 : Math.max(0.04, Math.min(1, frac));
  return (
    <div className={`orb orb-${phase}`} style={{ width: size, height: size }} aria-hidden="true">
      <svg viewBox="0 0 120 120" width={size} height={size}>
        <circle className="orb-sonar s1" cx="60" cy="60" r="20" />
        <circle className="orb-sonar s2" cx="60" cy="60" r="20" />
        <circle className="orb-sonar s3" cx="60" cy="60" r="20" />
        <circle className="orb-track" cx="60" cy="60" r={R} />
        <circle className="orb-fill" cx="60" cy="60" r={R} strokeDasharray={C} strokeDashoffset={C * (1 - f)} transform="rotate(-90 60 60)" />
        <circle className="orb-disc" cx="60" cy="60" r="40" />
        <circle className="orb-core" cx="60" cy="60" r="9" />
        <path className="orb-check" d="M41 61.5 54 74 79 47" pathLength={1} />
      </svg>
      {children ? <div className="orb-in">{children}</div> : null}
    </div>
  );
}

/** While the address is on screen: a small orb, what we're doing, and how long we've been at it. */
export function Listening({ chainName, since }: { chainName: string; since: number }) {
  const lines = [t("Watching {chainName} for your payment", { chainName }), t("It usually shows up moments after you send"), t("This page updates by itself as soon as it lands")];
  const [i, setI] = useState(0);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const a = setInterval(() => setI((x) => (x + 1) % lines.length), 4200);
    const b = setInterval(() => setNow(Date.now()), 1000);
    return () => (clearInterval(a), clearInterval(b));
  }, [lines.length]);
  const secs = Math.max(0, Math.floor((now - since) / 1000));
  return (
    <div className="listening" role="status" aria-live="polite">
      <Orb phase="listening" size={44} />
      <span className="listening-text">
        <b>{t("Waiting for your payment")}</b>
        <span key={i} className="listening-line">
          {lines[i]}
        </span>
      </span>
      <span className="listening-time num" aria-label={t("Watching for {secs} seconds", { secs })}>
        {mmss(secs)}
      </span>
    </div>
  );
}

export type Stage = { label: string; state: "done" | "now" | "next"; note?: string };

/** The steps of a payment, so the customer sees what's done and what's next. */
export function Timeline({ stages }: { stages: Stage[] }) {
  return (
    <ol className="timeline" aria-label={t("Payment steps")}>
      {stages.map((s) => (
        <li key={s.label} className={`tl-${s.state}`} aria-current={s.state === "now" ? "step" : undefined}>
          <span className="tl-dot" aria-hidden="true" />
          <span className="tl-label">{s.label}</span>
          {s.note ? <span className="tl-note num">{s.note}</span> : null}
        </li>
      ))}
    </ol>
  );
}
