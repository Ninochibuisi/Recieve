/**
 * The till: take a payment in person.
 *
 * Staff type the amount, and the screen shows a code the customer scans with their phone to pay from any wallet.
 * The screen follows the payment until it's confirmed on the network, then shows Paid in large type. It runs on
 * the signed-in team member's session, so no key is ever kept in the shop's browser, and a Cashier can use it
 * without being able to change anything else.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, cancelled, type Project, type TillSale, type TillStatus } from "./api";
import { Button, Problem, Qr } from "./ui";

const usd = (cents: number) => (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
const errText = (e: unknown, fallback: string) => (cancelled(e) ? null : e instanceof ApiError ? e.message : fallback);
const KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "00", "0", "back"] as const;

const WORDS: Record<TillStatus["state"], { title: string; text: string; tone: string }> = {
  waiting: { title: "Scan to pay", text: "Open the camera on your phone and point it at the code. Any wallet works.", tone: "" },
  confirming: { title: "Payment on its way", text: "We've seen it. The network is confirming it now; this usually takes under a minute.", tone: "wait" },
  paid: { title: "Paid", text: "The payment is confirmed. Thank you!", tone: "ok" },
  short: { title: "Not quite enough", text: "Less than the full amount arrived. The customer can send the rest to the same code.", tone: "warn" },
  expired: { title: "This code has run out", text: "Nothing arrived in time. Start the sale again.", tone: "warn" },
  review: { title: "Paid, being checked", text: "The money arrived and our team is checking it. You'll see it in Payments once it's cleared.", tone: "wait" },
};

export function Till({ org, project }: { org: string; project: Project }) {
  const [cents, setCents] = useState(0);
  const [note, setNote] = useState("");
  const [sale, setSale] = useState<TillSale | null>(null);
  const [status, setStatus] = useState<TillStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const live = useRef<HTMLParagraphElement>(null);

  const press = (k: (typeof KEYS)[number]) =>
    setCents((c) => {
      if (k === "back") return Math.floor(c / 10);
      const next = Number(`${c}${k}`);
      return next > 100_000_000 ? c : next;
    });

  // Typing on a keyboard works too.
  useEffect(() => {
    if (sale) return;
    const on = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement) return;
      if (/^[0-9]$/.test(e.key)) press(e.key as (typeof KEYS)[number]);
      else if (e.key === "Backspace") press("back");
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, [sale]);

  const charge = async () => {
    if (cents < 100) return setError("Enter at least $1.00.");
    setBusy(true);
    setError(null);
    try {
      const r = await api.tillStart(org, project.id, { amountCents: cents, ...(note.trim() ? { note: note.trim() } : {}) });
      setSale(r.sale);
      setStatus({ state: "waiting", amountCents: r.sale.amountCents });
    } catch (e) {
      setError(errText(e, "Couldn't start the sale."));
    } finally {
      setBusy(false);
    }
  };

  const check = useCallback(async () => {
    if (!sale) return;
    try {
      setStatus((await api.tillStatus(org, project.id, sale.id)).sale);
    } catch (e) {
      setError(errText(e, "Couldn't check the payment. Still trying."));
    }
  }, [org, project.id, sale]);

  // Every 3 seconds while the sale is open; stops once it's settled one way or the other.
  useEffect(() => {
    if (!sale || (status && ["paid", "expired", "review"].includes(status.state))) return;
    const t = setInterval(() => void check(), 3_000);
    return () => clearInterval(t);
  }, [sale, status, check]);

  const reset = () => {
    setSale(null);
    setStatus(null);
    setCents(0);
    setNote("");
    setError(null);
  };

  if (sale && status) {
    const w = WORDS[status.state];
    return (
      <div className={`panel till till-sale${w.tone ? ` tone-${w.tone}` : ""}`}>
        <p className="till-amount num">{usd(status.amountCents)}</p>
        <p className="muted">
          {sale.merchantName}
          {sale.saleCents < status.amountCents ? ` · ${usd(sale.saleCents)} plus ${usd(status.amountCents - sale.saleCents)} payment fee` : ""}
        </p>
        {status.state === "waiting" || status.state === "short" ? (
          <div className="till-code">
            <Qr text={sale.checkout_url} label={`Code to scan to pay ${usd(status.amountCents)} to ${sale.merchantName}`} size={280} />
          </div>
        ) : (
          <div className={`till-mark tone-${w.tone || "wait"}`} aria-hidden="true">
            {status.state === "paid" ? "✓" : status.state === "expired" ? "!" : "…"}
          </div>
        )}
        <h2 className="h1" ref={live} aria-live="polite">
          {w.title}
        </h2>
        <p className="till-text">{w.text}</p>
        {status.state === "short" && status.receivedCents ? <p className="strong">{usd(status.receivedCents)} of {usd(status.amountCents)} received</p> : null}
        <Problem error={error} />
        <div className="row center">
          {status.state === "paid" || status.state === "review" || status.state === "expired" ? (
            <Button kind="ink" onClick={reset}>
              New sale
            </Button>
          ) : (
            <Button kind="ghost" onClick={reset}>
              Cancel
            </Button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="panel till">
      <p className="till-amount num" aria-live="polite" aria-label={`Amount ${usd(cents)}`}>
        {usd(cents)}
      </p>
      <div className="till-keys" role="group" aria-label="Amount keypad">
        {KEYS.map((k) => (
          <button key={k} type="button" className="till-key" onClick={() => press(k)} aria-label={k === "back" ? "Delete last digit" : k}>
            {k === "back" ? "⌫" : k}
          </button>
        ))}
      </div>
      <label className="till-note">
        <span className="small muted">Note for your records (optional)</span>
        <input className="input" maxLength={60} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Table 4, order 1022" />
      </label>
      <Problem error={error} />
      <Button kind="ink" className="till-charge" busy={busy} disabled={cents < 100} onClick={() => void charge()}>
        Charge {usd(cents)}
      </Button>
      <p className="muted small">Customers pay with crypto from any wallet or exchange. The money goes to this project's payout address like any other payment.</p>
    </div>
  );
}
