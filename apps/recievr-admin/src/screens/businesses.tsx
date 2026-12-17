import { useState } from "react";
import { api, type BusinessReview } from "../api";
import { ago, Button, Empty, useLoad, useStepUp, useToast, when } from "../ui";

const VOLUME: Record<string, string> = { "under-10k": "Under $10,000 a month", "10k-100k": "$10,000 to $100,000 a month", "100k-1m": "$100,000 to $1 million a month", "over-1m": "Over $1 million a month" };
const STATUS: Record<BusinessReview["status"], { label: string; tone: string }> = {
  submitted: { label: "Waiting for you", tone: "tone-warn" },
  approved: { label: "Approved", tone: "tone-ok" },
  declined: { label: "Declined", tone: "tone-idle" },
};
const country = (code: string) => {
  try {
    return new Intl.DisplayNames(["en"], { type: "region" }).of(code) ?? code;
  } catch {
    return code;
  }
};

/** Businesses that sent their details from the live dashboard. Nothing with real money opens until one is approved here. */
export function Businesses() {
  const { data, error, reload } = useLoad(() => api.reviews());
  if (error) return <div className="notice tone-bad">{error}</div>;
  if (!data) return <div className="loading" aria-busy="true" />;
  const waiting = data.reviews.filter((r) => r.status === "submitted");
  const done = data.reviews.filter((r) => r.status !== "submitted");
  return (
    <div className="page narrow">
      <header className="page-head">
        <div>
          <p className="eyebrow">Live payments</p>
          <h1 className="h1">Businesses</h1>
          <p className="muted">Businesses sign up on the live dashboard and send their details. They can't make live projects or keys until you approve them here.</p>
        </div>
      </header>
      {!data.on ? <div className="notice tone-idle">Business reviews run on the live server. This is the test server, where every account opens in test mode without one.</div> : null}
      {data.on && !waiting.length ? <Empty title="Nobody waiting">New businesses show up here when they send their details.</Empty> : null}
      {waiting.map((r) => (
        <Review key={r.id} r={r} reload={reload} />
      ))}
      {done.length ? (
        <section className="panel">
          <div className="panel-head">
            <h2 className="h2">Decided</h2>
          </div>
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Business</th>
                <th scope="col">Decision</th>
                <th scope="col">By</th>
                <th scope="col">When</th>
              </tr>
            </thead>
            <tbody>
              {done.map((r) => (
                <tr key={r.id}>
                  <td>
                    {r.business?.legalName ?? r.name}
                    <span className="muted small"> · {r.projects} project{r.projects === 1 ? "" : "s"}</span>
                  </td>
                  <td>
                    <span className={`badge ${STATUS[r.status].tone}`}>{STATUS[r.status].label}</span>
                    {r.note ? <span className="muted small"> {r.note}</span> : null}
                  </td>
                  <td className="muted">{r.decidedBy}</td>
                  <td className="muted">{r.decidedAt ? when(r.decidedAt) : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : null}
    </div>
  );
}

function Review({ r, reload }: { r: BusinessReview; reload: () => Promise<void> }) {
  const stepUp = useStepUp();
  const toast = useToast();
  const [declining, setDeclining] = useState(false);
  const [note, setNote] = useState("");
  const b = r.business;
  return (
    <section className="panel">
      <div className="panel-head">
        <h2 className="h2">{b?.legalName ?? r.name}</h2>
        <span className="muted small">Sent {ago(r.submittedAt ?? r.createdAt)}</span>
      </div>
      {b ? (
        <dl className="facts">
          <dt>Trades as</dt>
          <dd>{r.name}</dd>
          <dt>Country</dt>
          <dd>{country(b.country)}</dd>
          <dt>Website</dt>
          <dd>
            <a href={b.website} target="_blank" rel="noreferrer noopener">
              {b.website}
            </a>
          </dd>
          <dt>Sells</dt>
          <dd>{b.sells}</dd>
          <dt>Expects</dt>
          <dd>{VOLUME[b.monthlyVolume] ?? b.monthlyVolume}</dd>
          <dt>Applicant</dt>
          <dd>{b.applicantRole}</dd>
          {r.owners.length ? (
            <>
              <dt>Owners</dt>
              <dd>{r.owners.join(", ")}</dd>
            </>
          ) : null}
        </dl>
      ) : null}
      <p className="field-hint gap-top">Open the website and check it matches what they sell. Approving lets them make live projects and take real payments.</p>
      {declining ? (
        <div className="field gap-top">
          <label htmlFor={`note-${r.id}`}>What should they change?</label>
          <textarea id={`note-${r.id}`} className="input" rows={3} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Your website doesn't load. Send your details again once it's up." autoFocus />
          <p className="field-hint">They see this in their dashboard and by email.</p>
        </div>
      ) : null}
      <div className="row end gap-top">
        {declining ? (
          <>
            <Button kind="ghost" onClick={() => setDeclining(false)}>
              Cancel
            </Button>
            <Button
              kind="ghost"
              disabled={note.trim().length < 3}
              onClick={() =>
                stepUp({
                  title: `Decline ${b?.legalName ?? r.name}?`,
                  detail: "They can change their details and send them again.",
                  confirm: "Decline",
                  danger: true,
                  run: async (proof) => {
                    await api.decideReview(r.id, false, note.trim(), proof);
                    toast("Declined. They've been told why.");
                    await reload();
                  },
                })
              }
            >
              Decline with this note
            </Button>
          </>
        ) : (
          <>
            <Button kind="ghost" onClick={() => setDeclining(true)}>
              Decline
            </Button>
            <Button
              kind="black"
              onClick={() =>
                stepUp({
                  title: `Approve ${b?.legalName ?? r.name} for live payments?`,
                  detail: "They can make live projects and keys right away, and we email them now.",
                  confirm: "Approve",
                  run: async (proof) => {
                    await api.decideReview(r.id, true, null, proof);
                    toast("Approved. They've been emailed.");
                    await reload();
                  },
                })
              }
            >
              Approve
            </Button>
          </>
        )}
      </div>
    </section>
  );
}
