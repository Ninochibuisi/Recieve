import { T, dateLocale, t } from "../i18n";
import { formatUsd } from "@recievr/core/amounts";
import { useState } from "react";
import type { CheckoutApi, Progress, QuoteView, SessionView } from "../api";
import { BRAND } from "../brand";
import { useToast } from "../ui/feedback";
import { BankIcon, CardIcon, CheckIcon, CopyChip, PayButton, ReportLink, TokenGlyph, useCopy } from "../ui/primitives";
import { EmailReceipt } from "./EmailReceipt";
import { displayPay, rateLine } from "./Review";

const short = (h: string) => `${h.slice(0, 8)}...${h.slice(-6)}`;
const day = (ms: number) => new Date(ms).toLocaleDateString(dateLocale(), { day: "numeric", month: "short", year: "numeric" });
const time = (ms: number) => new Date(ms).toLocaleTimeString(dateLocale(), { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** A ticket the customer can keep. */
export function Receipt({ session, quote, local, cardCents, txHash, paidAt, paidOn, embedded, onDone, api, onReport }: { session: SessionView; /** Null when it was paid from a bank account: then `local` says what was sent. */ quote: QuoteView | null; local?: { amount: string; method: string }; /** What was paid by card. There is no transaction to show. */ cardCents?: number; paidOn?: Progress["paidOn"]; txHash: string; paidAt: number; embedded: boolean; onDone: () => void; api: CheckoutApi; onReport: () => void }) {
  const { copied, copy } = useCopy();
  const receiptId = session.id.replace(/^sess_/, "").toUpperCase();
  return (
    <section className="flow">
      <article className="ticket" aria-label={t("Receipt")}>
        <div className="ticket-top">
          <span className="state-badge ok-badge" aria-hidden="true">
            <CheckIcon size={30} />
          </span>
          <h1 className="title">{t("Payment complete")}</h1>
          <p className="hero-sub wide"><T k="{merchantName} has your payment." v={{ merchantName: session.merchantName }} /></p>
        </div>

        <div className="ticket-cut" aria-hidden="true" />

        <div className="ticket-body">
          <div className="ticket-grid">
            <div>
              <span className="t-label">{t("Receipt")}</span>
              <span className="t-value mono">{receiptId}</span>
            </div>
            <div className="right">
              <span className="t-label">{t("Amount")}</span>
              <span className="t-value num">{formatUsd(cardCents ?? session.amountCents)}</span>
            </div>
            <div>
              <span className="t-label">{t("Date and time")}</span>
              <span className="t-value num">
                {day(paidAt)} · {time(paidAt)}
              </span>
            </div>
            <div className="right">
              <span className="t-label">{t("Order")}</span>
              <span className="t-value">{session.reference}</span>
            </div>
          </div>

          {local ? (
            <div className="paid-with">
              <span className="bank-icon" aria-hidden="true">
                <BankIcon />
              </span>
              <span className="grow">
                <span className="pw-amount num">{local.amount}</span>
                <span className="pw-sub">{local.method}</span>
              </span>
            </div>
          ) : null}
          {cardCents !== undefined ? (
            <div className="paid-with">
              <span className="bank-icon" aria-hidden="true">
                <CardIcon />
              </span>
              <span className="grow">
                <span className="pw-amount">{t("Card")}</span>
                <span className="pw-sub">{t("Paid straight to {merchantName}", { merchantName: session.merchantName })}</span>
              </span>
            </div>
          ) : null}
          {quote ? (
          <div className="paid-with">
            <TokenGlyph symbol={paidOn?.symbol ?? quote.option.symbol} chain={paidOn?.chain ?? quote.option.chain} size={36} />
            <span className="grow">
              <span className="pw-amount num">
                {paidOn && paidOn.symbol !== quote.option.symbol ? paidOn.symbol : `${displayPay(quote)} ${quote.option.symbol}`}
              </span>
              <span className="pw-sub"><T k="on {chainName}{rateLine}" v={{ chainName: paidOn?.chainName ?? quote.option.chainName, rateLine: !quote.direct && <> · {rateLine(quote)}</> }} /></span>
            </span>
          </div>
          ) : null}
        </div>

        {txHash ? (
          <div className="ticket-stub">
            <span className="t-label">{t("Transaction")}</span>
            <span className="stub-row">
              <span className="mono">{short(txHash)}</span>
              <CopyChip copied={copied === t("Transaction")} onClick={() => copy(t("Transaction"), txHash)} label={t("Transaction")} />
            </span>
          </div>
        ) : null}
      </article>

      <div className="actions">
        {embedded ? <PayButton onClick={onDone}>{t("Done")}</PayButton> : session.returnUrl ? <PayButton href={session.returnUrl}><T k="Back to {merchantName}" v={{ merchantName: session.merchantName }} /></PayButton> : null}
        <PayButton variant="soft" onClick={() => window.print()}>{t("Save receipt")}</PayButton>
        <ShareProof api={api} />
      </div>

      <EmailReceipt session={session} api={api} />
      <Rate api={api} />
      <ReportLink onReport={onReport} label={t("Something not right with this payment? Tell us")} />

      {session.receiptInvite && session.poweredBy && /^https:\/\//.test(session.poweredBy) && (
        <p className="invite"><T k="Paid with {name}. {site}." v={{ name: BRAND.name, site: <a href={session.poweredBy} target="_blank" rel="noopener noreferrer">{t("Take crypto payments on your own site")}</a> }} /></p>
      )}
    </section>
  );
}

/** Sends a link that proves the payment: the phone's own share sheet, or copied where there isn't one. */
function ShareProof({ api }: { api: CheckoutApi }) {
  const notify = useToast();
  const [url, setUrl] = useState("");
  const share = async () => {
    try {
      const link = url || (await api.proof()).url;
      setUrl(link);
      if (navigator.share) await navigator.share({ title: t("Proof of payment"), url: link });
      else {
        await navigator.clipboard.writeText(link);
        notify("success", t("Link copied"), t("Anyone who opens it can check this payment."));
      }
    } catch (e) {
      if ((e as Error).name === "AbortError") return;
      notify("warn", t("Couldn't share that"), t("Your payment is fine. Try again in a moment."));
    }
  };
  return (
    <PayButton variant="soft" onClick={() => void share()}>{t("Share proof of payment")}</PayButton>
  );
}

const FACES = [
  { n: 1, label: "Not at all", mouth: "M7 15.5c1.4-1.6 4.6-1.6 6 0" },
  { n: 2, label: "Not really", mouth: "M7.5 14.8c1.3-.8 3.7-.8 5 0" },
  { n: 3, label: "It was okay", mouth: "M7.5 14h5" },
  { n: 4, label: "Good", mouth: "M7.5 13.4c1.3.9 3.7.9 5 0" },
  { n: 5, label: "Loved it", mouth: "M6.8 12.6c1.6 2.4 4.8 2.4 6.4 0" },
] as const;

/** One question after paying, answered in a tap. A comment is optional. */
function Rate({ api }: { api: CheckoutApi }) {
  const notify = useToast();
  const [picked, setPicked] = useState<number | null>(null);
  const [comment, setComment] = useState("");
  const [stage, setStage] = useState<"ask" | "comment" | "sending" | "thanks">("ask");
  const send = async (rating: number, text?: string) => {
    setStage("sending");
    try {
      await api.feedback(rating, text?.trim() || undefined);
      setStage("thanks");
    } catch {
      notify("warn", t("Couldn't send that"), t("Your payment is fine. Try again in a moment."));
      setStage("comment");
    }
  };
  if (stage === "thanks")
    return (
      <div className="rate rate-thanks" role="status">
        <b>{t("Thanks for telling us")}</b>
        <span>{t("It helps us improve.")}</span>
      </div>
    );
  return (
    <div className="rate">
      <p className="rate-q" id="rate-q"><T k="Did you enjoy paying with {name}?" v={{ name: BRAND.name }} /></p>
      <div className="rate-faces" role="radiogroup" aria-labelledby="rate-q">
        {FACES.map((f) => (
          <button
            key={f.n}
            type="button"
            role="radio"
            aria-checked={picked === f.n}
            aria-label={t(f.label)}
            title={t(f.label)}
            className={`face ${picked === f.n ? "on" : ""} ${picked !== null && picked !== f.n ? "dim" : ""}`}
            disabled={stage === "sending"}
            onClick={() => {
              setPicked(f.n);
              setStage("comment");
            }}
          >
            <svg viewBox="0 0 20 20" width="30" height="30" aria-hidden="true">
              <circle cx="10" cy="10" r="8.6" />
              <circle cx="7.3" cy="8.4" r="1" className="eye" />
              <circle cx="12.7" cy="8.4" r="1" className="eye" />
              <path d={f.mouth} />
            </svg>
          </button>
        ))}
      </div>
      {picked !== null && (
        <form
          className="rate-more"
          onSubmit={(e) => {
            e.preventDefault();
            void send(picked, comment);
          }}
        >
          <label className="sr-only" htmlFor="rate-comment">{t("Anything we could do better? (optional)")}</label>
          <textarea id="rate-comment" className="field-input" rows={2} maxLength={500} placeholder={picked >= 4 ? t("What did you like? (optional)") : t("What could we do better? (optional)")} value={comment} onChange={(e) => setComment(e.target.value)} />
          <PayButton type="submit" variant="soft" state={stage === "sending" ? "busy" : "idle"} busyLabel={t("Sending")}>{t("Send")}</PayButton>
        </form>
      )}
    </div>
  );
}
