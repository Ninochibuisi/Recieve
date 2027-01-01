import type { SessionView } from "../api";
import { t } from "../i18n";

export type Protect = { on: boolean; email: string };
export const goodEmail = (v: string) => /^[^\s@]{1,64}@[^\s@]{1,190}\.[A-Za-z]{2,24}$/.test(v.trim());

/** Pay the shop now, or have the money wait. What waiting means is said before anything is paid. */
export function ProtectChoice({ session, offer, value, onChange, disabled }: { session: SessionView; offer: { sendDays: number; checkDays: number }; value: Protect; onChange: (v: Protect) => void; disabled: boolean }) {
  return (
    <fieldset className="sheet-card protect" disabled={disabled}>
      <legend className="sr-only">{t("When the shop gets your money")}</legend>
      {[
        { on: false, title: t("Pay the shop now"), sub: t("It has your money at once.") },
        { on: true, title: t("Pay when it arrives"), sub: t("Your money waits until you have it.") },
      ].map((c) => (
        <label key={String(c.on)} className={`protect-row ${value.on === c.on ? "on" : ""}`}>
          <input type="radio" name="protect" checked={value.on === c.on} onChange={() => onChange({ ...value, on: c.on })} />
          <span className="grow">
            <span className="coin-sym">{c.title}</span>
            <span className="coin-name">{c.sub}</span>
          </span>
        </label>
      ))}
      {value.on ? (
        <div className="protect-more">
          <ul className="protect-facts">
            <li>{t("{merchantName} has {n} days to send it, or you get everything back.", { merchantName: session.merchantName, n: offer.sendDays })}</li>
            <li>{t("Once it's sent, you have {n} days to say something's wrong. After that, the shop is paid.", { n: offer.checkDays })}</li>
            <li>{t("If you two can't agree, our team decides how it's split.")}</li>
          </ul>
          <label className="field">
            <span className="field-label">{t("Your email, so you can come back")}</span>
            <input className="field-input" type="email" autoComplete="email" inputMode="email" placeholder="you@example.com" value={value.email} onChange={(e) => onChange({ ...value, email: e.target.value })} />
          </label>
        </div>
      ) : null}
    </fieldset>
  );
}
