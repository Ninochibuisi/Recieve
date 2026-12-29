import { T, say, t } from "../i18n";
import { useState } from "react";
import type { CheckoutApi, ReceiptStatus, SessionView } from "../api";
import { PayButton } from "../ui/primitives";

/** What the customer asked for, shared by the waiting screen and the receipt screen. */
const asked = new Map<string, ReceiptStatus>();

const EMAIL_RE = /^[^\s@<>"']{1,64}@[^\s@<>"']+\.[^\s@<>"']{2,}$/;

/**
 * An optional emailed receipt. The address is sent only after the customer
 * ticks the box under the promise the server gave, shown word for word.
 */
export function EmailReceipt({ session, api }: { session: SessionView; api: CheckoutApi }) {
  const offer = session.receipts;
  const [status, setStatus] = useState<ReceiptStatus | undefined>(asked.get(session.id) ?? offer?.requested);
  const [email, setEmail] = useState("");
  const [agreed, setAgreed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!offer) return null;

  if (status && status.status !== "failed")
    return (
      <div className="receipt-mail receipt-mail-done" role="status">
        <b>{status.status === "sent" ? t("Receipt sent") : t("We'll email your receipt")}</b>
        <span><T k="To {to}{final} The address is deleted after that." v={{ to: status.to, final: status.status === "sent" ? "." : t(" once the payment is final.") }} /></span>
      </div>
    );

  const valid = EMAIL_RE.test(email.trim());
  const submit = async () => {
    if (!valid || !agreed || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.emailReceipt(email.trim(), true);
      asked.set(session.id, r);
      setStatus(r);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Couldn't save that. Try again."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="receipt-mail"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <label className="field">
        <span className="field-label">{t("Email me a receipt (optional)")}</span>
        <input className="field-input" type="email" inputMode="email" autoComplete="email" maxLength={120} placeholder="you@example.com" value={email} onChange={(e) => setEmail(e.target.value)} />
      </label>
      <label className="consent">
        <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
        <span><T k="I agree. {consent}" v={{ consent: say(offer.consent) }} /></span>
      </label>
      {error && (
        <p className="consent-error" role="alert">
          {error}
        </p>
      )}
      <PayButton type="submit" variant="soft" state={busy ? "busy" : "idle"} busyLabel={t("Saving")} disabled={!valid || !agreed}>{t("Email my receipt")}</PayButton>
    </form>
  );
}
