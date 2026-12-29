import { currentLang, t } from "../i18n";
import { useMemo, useState } from "react";
import type { CheckoutApi } from "../api";
import { PayButton } from "../ui/primitives";

/**
 * For payments of $1,000 or more: the customer's name and country, asked once
 * before a coin is picked, as rules on large payments expect.
 */
export function PayerDetails({ api, onDone }: { api: CheckoutApi; onDone: () => void }) {
  const [name, setName] = useState("");
  const [country, setCountry] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const countries = useMemo(() => {
    const names = new Intl.DisplayNames([currentLang()], { type: "region" });
    const codes: string[] = [];
    for (let a = 65; a <= 90; a++) for (let b = 65; b <= 90; b++) codes.push(String.fromCharCode(a, b));
    return codes
      .map((c) => {
        try {
          const n = names.of(c);
          return n && n !== c ? { code: c, name: n } : null;
        } catch {
          return null;
        }
      })
      .filter((x): x is { code: string; name: string } => !!x && !/^(EU|EZ|UN|ZZ|QO|XA|XB)$/.test(x.code))
      .sort((x, y) => x.name.localeCompare(y.name));
  }, []);
  const ok = name.trim().length >= 2 && /^[A-Z]{2}$/.test(country);
  return (
    <form
      className="receipt-mail payer"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!ok || busy) return;
        setBusy(true);
        setError(null);
        try {
          await api.setPayer(name.trim(), country);
          onDone();
        } catch (err) {
          setError(err instanceof Error ? err.message : t("Couldn't save that. Try again."));
        } finally {
          setBusy(false);
        }
      }}
    >
      <h2 className="card-label">{t("Before you pay")}</h2>
      <p className="payer-note">{t("For payments of $1,000 or more we ask who is paying. It stays with the payment record and is never shown to anyone else.")}</p>
      <label className="field">
        <span className="field-label">{t("Full name")}</span>
        <input className="field-input" autoComplete="name" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label className="field">
        <span className="field-label">{t("Country")}</span>
        <select className="field-input" autoComplete="country" value={country} onChange={(e) => setCountry(e.target.value)}>
          <option value="">{t("Choose")}</option>
          {countries.map((c) => (
            <option key={c.code} value={c.code}>
              {c.name}
            </option>
          ))}
        </select>
      </label>
      {error && (
        <p className="consent-error" role="alert">
          {error}
        </p>
      )}
      <PayButton type="submit" state={busy ? "busy" : "idle"} busyLabel={t("Saving")} disabled={!ok}>{t("Continue")}</PayButton>
    </form>
  );
}
