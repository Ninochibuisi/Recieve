import { useState } from "react";
import { api, type HoldMoney } from "./api";
import { Button, Field, Problem, when } from "./ui";
import { errText } from "./words";

/** What the business does about a payment that's waiting for its order: send it, say so, and answer if something's wrong. */
export function Protected({ org, project, id, hold, onChange }: { org: string; project: string; id: string; hold: HoldMoney; onChange: () => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>, failed: string) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      setText("");
      setDone(true);
      onChange();
    } catch (e) {
      setError(errText(e, failed));
    } finally {
      setBusy(false);
    }
  };
  const TITLE = { held: "Send this order", sent: "Waiting for the buyer", disputed: "The buyer says something is wrong", paid: "Paid to you", returned: "Went back to the buyer" };
  return (
    <div className="panel stack" data-testid="protected">
      <div>
        <h2 className="h2">{TITLE[hold.stage]}</h2>
        <p className="muted">
          {hold.stage === "held"
            ? `The money is waiting for you. Send it and say so by ${when(hold.sendBy)}, or it goes back to the buyer. Can't send it? Do nothing.`
            : hold.stage === "sent"
              ? `You're paid when the buyer says they have it, or on ${when(hold.objectBy ?? hold.sendBy)} if they say nothing.`
              : hold.stage === "disputed"
                ? "The money stays where it is until this is settled. Answer with what you know. Happy to give it back? Say so, and our team returns it. Otherwise they decide after a day, from what you've both written."
                : hold.returnedCents && hold.stage === "paid"
                  ? "Part of it went back to the buyer."
                  : hold.stage === "paid"
                    ? "It's in your payout wallet."
                    : "All of it, without a fee."}
        </p>
        {hold.tracking ? <p className="small muted">Sent with: {hold.tracking}</p> : null}
      </div>
      {hold.notes.length ? (
        <ul className="rows">
          {hold.notes.map((n, i) => (
            <li key={i}>
              <span className="small muted">
                {n.from === "shop" ? "You" : "Buyer"}, {when(n.at)}
              </span>
              <p className="pre-line break">{n.text}</p>
            </li>
          ))}
        </ul>
      ) : null}
      <Problem error={error} />
      {hold.stage === "held" && done ? (
        <p className="muted" role="status">Saved. This changes once the network shows it, usually within a minute.</p>
      ) : hold.stage === "held" ? (
        <form className="stack-sm" onSubmit={(e) => (e.preventDefault(), void run(() => api.markSent(org, project, id, text.trim()), "Couldn't save that."))}>
          <Field label="Tracking (optional)" hint="The buyer sees it.">
            {(i, d) => <input id={i} aria-describedby={d} className="input" maxLength={200} value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" />}
          </Field>
          <div className="row">
            <Button kind="ink" type="submit" busy={busy}>I've sent it</Button>
          </div>
        </form>
      ) : hold.stage === "disputed" ? (
        <form className="stack-sm" onSubmit={(e) => (e.preventDefault(), void run(() => api.sayToBuyer(org, project, id, text.trim()), "Couldn't send that."))}>
          <Field label="Your answer" hint="The buyer and our team see it.">
            {(i, d) => <textarea id={i} aria-describedby={d} className="input area" maxLength={1_000} value={text} onChange={(e) => setText(e.target.value)} />}
          </Field>
          <div className="row">
            <Button kind="ink" type="submit" busy={busy} disabled={!text.trim()}>Send answer</Button>
          </div>
        </form>
      ) : null}
    </div>
  );
}
