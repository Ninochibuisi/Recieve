import { useState } from "react";
import { api, type BusinessReview, type DirectoryEntry, type Tier } from "../api";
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

/** Businesses that sent their details from the live dashboard. They take payments without this; approving marks them verified. */
export function Businesses() {
  const { data, error, reload } = useLoad(() => api.reviews());
  if (error) return <div className="notice tone-bad">{error}</div>;
  if (!data) return <div className="loading" aria-busy="true" />;
  const waiting = data.reviews.filter((r) => r.status === "submitted");
  const done = data.reviews.filter((r) => r.status !== "submitted");
  const approved = data.reviews.filter((r) => r.status === "approved").sort((a, b) => Number(!!b.raise) - Number(!!a.raise));
  return (
    <div className="page narrow">
      <header className="page-head">
        <div>
          <p className="eyebrow">Live payments</p>
          <h1 className="h1">Businesses</h1>
          <p className="muted">Businesses take payments as soon as they sign up. Review the details they send, and set limits on one that needs a closer look.</p>
        </div>
      </header>
      {!data.on ? <div className="notice tone-idle">Business reviews run on the live server. This is the test server, where every account opens in test mode without one.</div> : null}
      {data.on ? <Directory /> : null}
      {data.on && !waiting.length ? <Empty title="Nobody waiting">New businesses show up here when they send their details.</Empty> : null}
      {waiting.map((r) => (
        <Review key={r.id} r={r} reload={reload} />
      ))}
      {approved.length ? (
        <section className="panel">
          <div className="panel-head">
            <h2 className="h2">Limits</h2>
            <span className="muted small">Counted across all of a business's projects</span>
          </div>
          {approved.map((r) => (
            <LevelRow key={r.id} r={r} reload={reload} />
          ))}
        </section>
      ) : null}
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

const TIER_WORDS: Record<Tier, string> = { starter: "Starter", basic: "Basic", verified: "Verified", enhanced: "Enhanced" };
const usd = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
const toCents = (s: string) => {
  const n = Number(s.replace(/[$,\s]/g, ""));
  return Number.isFinite(n) && n >= 1 ? Math.round(n * 100) : null;
};

/** One approved business: its level, any request for more, and a way to change it. */
function LevelRow({ r, reload }: { r: BusinessReview; reload: () => Promise<void> }) {
  const stepUp = useStepUp();
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [tier, setTier] = useState<Tier>(r.level?.tier === "basic" ? "verified" : r.level?.tier === "starter" || !r.level ? "basic" : r.level.tier);
  const [per, setPer] = useState("");
  const [month, setMonth] = useState("");
  const name = r.business?.legalName ?? r.name;
  const custom = tier === "enhanced" ? { perCheckoutCents: toCents(per), monthlyCents: toCents(month) } : null;
  const ready = !custom || (custom.perCheckoutCents !== null && custom.monthlyCents !== null && custom.monthlyCents >= custom.perCheckoutCents);
  return (
    <div className="level-row">
      <div className="row between">
        <div>
          <p className="strong">{name}</p>
          <p className="muted small">{r.level ? `${usd(r.level.perCheckoutCents)} a payment, ${usd(r.level.monthlyCents)} over 30 days` : "No limits of its own (server launch limits only)"}</p>
        </div>
        <div className="row">
          {r.level ? <span className="badge">{TIER_WORDS[r.level.tier]}</span> : null}
          {!editing ? (
            <Button kind="ghost" onClick={() => setEditing(true)}>
              {r.level ? "Change" : "Set limits"}
            </Button>
          ) : null}
        </div>
      </div>
      {r.raise ? (
        <div className="notice tone-warn gap-top">
          {r.raise.by} asked {ago(r.raise.at)} for {usd(r.raise.monthlyCents)} a month: {r.raise.note}
        </div>
      ) : null}
      {editing ? (
        <div className="stack gap-top">
          <div className="field">
            <label htmlFor={`tier-${r.id}`}>Level</label>
            <select id={`tier-${r.id}`} className="input" value={tier} onChange={(e) => setTier(e.target.value as Tier)}>
              <option value="starter">Starter: $500 a payment, $2,000 over 30 days</option>
              <option value="basic">Basic: $1,000 a payment, $5,000 over 30 days</option>
              <option value="verified">Verified: $10,000 a payment, $50,000 over 30 days</option>
              <option value="enhanced">Enhanced: set by hand</option>
            </select>
            <p className="field-hint">Verified needs the owners' ID and proof of the business. Enhanced needs a closer look at where the money comes from.</p>
          </div>
          {tier === "enhanced" ? (
            <div className="row">
              <div className="field grow">
                <label htmlFor={`per-${r.id}`}>One payment, dollars</label>
                <input id={`per-${r.id}`} className="input" inputMode="decimal" value={per} onChange={(e) => setPer(e.target.value)} />
              </div>
              <div className="field grow">
                <label htmlFor={`month-${r.id}`}>30 days, dollars</label>
                <input id={`month-${r.id}`} className="input" inputMode="decimal" value={month} onChange={(e) => setMonth(e.target.value)} />
              </div>
            </div>
          ) : null}
          <div className="row end">
            <Button kind="ghost" onClick={() => setEditing(false)}>
              Cancel
            </Button>
            <Button
              kind="black"
              disabled={!ready}
              onClick={() =>
                stepUp({
                  title: `Set ${name} to ${TIER_WORDS[tier]}?`,
                  detail: "It applies to every project of theirs right away, and we email them.",
                  confirm: "Set level",
                  run: async (proof) => {
                    await api.setLevel(r.id, tier, custom ? { perCheckoutCents: custom.perCheckoutCents as number, monthlyCents: custom.monthlyCents as number } : {}, proof);
                    toast(`${name} is now ${TIER_WORDS[tier]}.`);
                    setEditing(false);
                    await reload();
                  },
                })
              }
            >
              Save level
            </Button>
          </div>
        </div>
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
      <p className="field-hint gap-top">Open the website and check it matches what they sell. Approving marks them verified and adds no limits. Declining stops their live payments until they send again.</p>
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
                  title: `Approve ${b?.legalName ?? r.name}'s details?`,
                  detail: "They're marked verified and we email them now. Their limits don't change.",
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

/** Find any business or person, and pause either. */
function Directory() {
  const stepUp = useStepUp();
  const toast = useToast();
  const [q, setQ] = useState("");
  const [results, setResults] = useState<DirectoryEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const search = async (query = q) => {
    setError(null);
    try {
      setResults((await api.directory(query.trim())).results);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't search.");
    }
  };
  return (
    <section className="panel">
      <div className="panel-head">
        <h2 className="h2">Find</h2>
      </div>
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          void search();
        }}
      >
        <input className="input grow" aria-label="Business name, email or id" placeholder="Business name, email or id" value={q} onChange={(e) => setQ(e.target.value)} />
        <Button kind="black" type="submit">
          Search
        </Button>
      </form>
      {error ? <div className="notice tone-bad gap-top">{error}</div> : null}
      {results && !results.length ? <p className="muted gap-top">Nothing matches.</p> : null}
      {results?.map((b) => (
        <div key={b.id} className="level-row">
          <div className="row between">
            <div>
              <p className="strong">{b.legalName ?? b.name}</p>
              <p className="muted small">
                {[b.country ? country(b.country) : null, b.status ?? "no details yet", b.level, `${b.projects} project${b.projects === 1 ? "" : "s"}`, `joined ${when(b.createdAt)}`].filter(Boolean).join(" · ")}
              </p>
            </div>
            {b.projects ? (
              <Button
                kind="ghost"
                onClick={() =>
                  stepUp({
                    title: b.paused ? `Let ${b.name} take payments again?` : `Pause every project of ${b.name}?`,
                    detail: b.paused ? "New checkouts open again right away." : "No new checkouts. Payments already under way still finish.",
                    confirm: b.paused ? "Unpause" : "Pause",
                    danger: !b.paused,
                    run: async (proof) => {
                      await api.pauseBusiness(b.id, !b.paused, proof);
                      toast(b.paused ? "Unpaused." : "Paused.");
                      await search();
                    },
                  })
                }
              >
                {b.paused ? "Unpause business" : "Pause business"}
              </Button>
            ) : null}
          </div>
          <ul className="rows gap-top">
            {b.people.map((p) => (
              <li key={p.id} className="row between">
                <span>
                  {p.email} <span className="muted small">· {p.role} · {p.passkeys ? `${p.passkeys} passkey${p.passkeys === 1 ? "" : "s"}` : "no passkey"}{p.authenticator ? " · authenticator" : ""}</span>
                  {p.suspended ? <span className="badge tone-warn"> Paused</span> : null}
                </span>
                <PersonPause p={p} name={b.name} done={() => search()} stepUp={stepUp} toast={toast} />
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}

function PersonPause({ p, done, stepUp, toast }: { p: DirectoryEntry["people"][number]; name: string; done: () => Promise<void>; stepUp: ReturnType<typeof useStepUp>; toast: ReturnType<typeof useToast> }) {
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState("");
  if (p.suspended)
    return (
      <Button
        kind="ghost"
        onClick={() =>
          stepUp({
            title: `Let ${p.email} sign in again?`,
            detail: "They can sign in and act as their role allows.",
            confirm: "Unpause",
            run: async (proof) => {
              await api.suspendPerson(p.id, false, null, proof);
              toast("Unpaused.");
              await done();
            },
          })
        }
      >
        Unpause
      </Button>
    );
  if (!asking)
    return (
      <Button kind="ghost" onClick={() => setAsking(true)}>
        Pause
      </Button>
    );
  return (
    <span className="row">
      <input className="input" aria-label={`Why pause ${p.email}`} placeholder="Why, for the record" maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
      <Button
        kind="ghost"
        disabled={reason.trim().length < 3}
        onClick={() =>
          stepUp({
            title: `Pause ${p.email}?`,
            detail: "They're signed out everywhere and can't sign in until you unpause them.",
            confirm: "Pause",
            danger: true,
            run: async (proof) => {
              await api.suspendPerson(p.id, true, reason.trim(), proof);
              toast("Paused. They've been signed out.");
              setAsking(false);
              await done();
            },
          })
        }
      >
        Pause
      </Button>
    </span>
  );
}
