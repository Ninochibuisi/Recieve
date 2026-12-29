/**
 * "Something wrong? Tell us." The customer says what happened and, if they
 * have it, the transaction ID. The server checks that one transaction against
 * the network and answers about this payment only. A report never moves money.
 */
import { T, say, t } from "../i18n";
import type { ChainId } from "@recievr/core/catalog";
import { useEffect, useRef, useState } from "react";
import type { CheckoutApi, ReportAnswer, ReportCategory, SessionView } from "../api";
import { CheckIcon, CloseIcon, PayButton } from "../ui/primitives";

const CHOICES: { id: ReportCategory; label: string; hint: string }[] = [
  { id: "not_showing", label: "I sent it, but it isn't showing", hint: "We'll look for your transaction on the network now." },
  { id: "wrong_amount", label: "I sent the wrong amount", hint: "A person checks what arrived and sorts it out with the store." },
  { id: "wrong_coin", label: "I sent a different coin or used another network", hint: "Tell us the network you used. Often it can be recovered." },
  { id: "other", label: "Something else", hint: "Tell us in a few words and a person will look." },
];

const OK: ReportAnswer["outcome"][] = ["complete", "found", "already_seen"];

export function ReportSheet({ api, session, chain, onClose }: { api: CheckoutApi; session: SessionView; chain: ChainId | null; onClose: () => void }) {
  const [category, setCategory] = useState<ReportCategory | null>(null);
  const [txHash, setTxHash] = useState("");
  const [net, setNet] = useState<ChainId | "">(chain ?? "");
  const [message, setMessage] = useState("");
  const [contact, setContact] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [answer, setAnswer] = useState<ReportAnswer | null>(null);
  const first = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    first.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !busy && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, busy]);

  const send = async (askPerson = false) => {
    if (!category) return;
    setBusy(true);
    setError(null);
    try {
      const tx = txHash.trim();
      setAnswer(
        await api.report({
          category,
          ...(tx ? { txHash: tx } : {}),
          ...(net && (tx || category === "wrong_coin") ? { chain: net } : {}),
          ...(message.trim() ? { message: message.trim() } : {}),
          ...(contact.trim() ? { contact: contact.trim() } : {}),
          ...(askPerson ? { askPerson: true } : {}),
        }),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : t("That didn't go through. Try again."));
    } finally {
      setBusy(false);
    }
  };

  const needsWords = category === "other";
  const canSend = !!category && !busy && (!needsWords || message.trim().length >= 3);
  const choice = CHOICES.find((c) => c.id === category);

  return (
    <div className="scrim" onClick={() => !busy && onClose()}>
      <div className="coin-sheet report-sheet" role="dialog" aria-modal="true" aria-labelledby="report-title" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-head">
          <span className="sheet-head-text">
            <b id="report-title" className="sheet-title">
              {answer ? t("What we found") : t("Tell us what happened")}
            </b>
            <span className="sheet-sub"><T k="About your payment to {merchantName}" v={{ merchantName: session.merchantName }} /></span>
          </span>
          <button className="icon-btn" onClick={onClose} aria-label={t("Close")} disabled={busy}>
            <CloseIcon />
          </button>
        </div>

        {answer ? (
          <div className="report-answer">
            <span className={`state-badge ${OK.includes(answer.outcome) ? "ok-badge" : answer.escalated ? "info-badge" : "warn-badge"}`} aria-hidden="true">
              {OK.includes(answer.outcome) ? (
                <CheckIcon size={28} />
              ) : answer.escalated ? (
                <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                  <circle cx="12" cy="8" r="3.5" />
                  <path d="M5 19.5c1.2-3.4 4-5 7-5s5.8 1.6 7 5" />
                </svg>
              ) : (
                "!"
              )}
            </span>
            <h2 className="title small-title" role="status">
              {say(answer.title)}
            </h2>
            <p className="hero-sub wide">{say(answer.body)}</p>
            {answer.escalated && <p className="fine-print"><T k="Reference {id}. Quote it if you contact {merchantName}." v={{ id: answer.id.replace(/^rpt_/, "").toUpperCase(), merchantName: session.merchantName }} /></p>}
            <div className="actions">
              <PayButton onClick={onClose}>{t("Done")}</PayButton>
              {!answer.escalated && !OK.includes(answer.outcome) && (
                <PayButton variant="soft" state={busy ? "busy" : "idle"} busyLabel={t("Sending")} onClick={() => void send(true)}>{t("Ask a person to look")}</PayButton>
              )}
              {!answer.escalated && answer.outcome === "not_yet_visible" && (
                <button className="link-btn" onClick={() => (setAnswer(null), setError(null))}>{t("Check again")}</button>
              )}
            </div>
          </div>
        ) : (
          <form
            className="report-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (canSend) void send();
            }}
          >
            <fieldset className="report-choices">
              <legend className="sr-only">{t("What happened?")}</legend>
              {CHOICES.map((c, i) => (
                <label key={c.id} className={`report-choice ${category === c.id ? "on" : ""}`}>
                  <input type="radio" name="report-category" value={c.id} checked={category === c.id} onChange={() => setCategory(c.id)} ref={i === 0 ? (first as never) : undefined} />
                  <span>{t(c.label)}</span>
                </label>
              ))}
            </fieldset>

            {choice && (
              <>
                <p className="net-note">{t(choice.hint)}</p>
                {category !== "other" && (
                  <label className="field">
                    <span className="field-label"><T k="Transaction ID {optional}" v={{ optional: category === "not_showing" ? "" : t("(if you have it)") }} /></span>
                    <input className="field-input mono" value={txHash} onChange={(e) => setTxHash(e.target.value.replace(/\s/g, ""))} placeholder={t("0x… or the ID from your exchange")} spellCheck={false} autoCapitalize="off" autoComplete="off" maxLength={100} inputMode="text" />
                    <span className="field-hint">{t("In your wallet or exchange history, open the transfer. It may be called a hash or TxID.")}</span>
                  </label>
                )}
                {(category === "wrong_coin" || txHash.trim()) && (
                  <label className="field">
                    <span className="field-label">{t("Network you sent on")}</span>
                    <select className="field-input" value={net} onChange={(e) => setNet(e.target.value as ChainId)}>
                      <option value="" disabled>{t("Choose a network")}</option>
                      {session.networks.map((n) => (
                        <option key={n.id} value={n.id}>
                          {n.name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <label className="field">
                  <span className="field-label">{needsWords ? t("What happened?") : t("Anything else? (optional)")}</span>
                  <textarea className="field-input" rows={2} maxLength={600} value={message} onChange={(e) => setMessage(e.target.value)} />
                </label>
                <label className="field">
                  <span className="field-label">{t("Email (optional)")}</span>
                  <input className="field-input" type="email" autoComplete="email" maxLength={120} value={contact} onChange={(e) => setContact(e.target.value)} />
                  <span className="field-hint">{t("Only if you'd like a reply. Used for this payment and nothing else.")}</span>
                </label>
              </>
            )}

            {error && (
              <p className="field-error" role="alert">
                {error}
              </p>
            )}
            <PayButton type="submit" disabled={!canSend} state={busy ? "busy" : "idle"} busyLabel={txHash.trim() ? t("Checking the network") : t("Sending")}>
              {txHash.trim() ? t("Check my payment") : t("Send")}
            </PayButton>
            <p className="fine-print">{t("We check only this payment. Nothing is moved or charged because of a report.")}</p>
          </form>
        )}
      </div>
    </div>
  );
}
