/**
 * The business: optional details Recievr may ask for, where that check stands,
 * and limits, only if an owner of Recievr has set some.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, ApiError, cancelled, type Business, type Limits, type OrgRef, type Review } from "./api";
import { site } from "./site";
import { Button, Field, Problem, when } from "./ui";

const errText = (e: unknown, fallback: string) => (cancelled(e) ? null : e instanceof ApiError ? e.message : fallback);

const VOLUME_WORDS: Record<string, string> = {
  "under-10k": "Under $10,000 a month",
  "10k-100k": "$10,000 to $100,000 a month",
  "100k-1m": "$100,000 to $1 million a month",
  "over-1m": "Over $1 million a month",
};

/** Every country and territory the browser has a name for, by name. */
function countries(): { code: string; name: string }[] {
  const names = new Intl.DisplayNames(["en"], { type: "region" });
  const out: { code: string; name: string }[] = [];
  const A = 65;
  for (let i = 0; i < 26; i++)
    for (let j = 0; j < 26; j++) {
      const code = String.fromCharCode(A + i, A + j);
      if (["EU", "EZ", "UN", "ZZ", "QO", "XA", "XB"].includes(code)) continue;
      let name: string | undefined;
      try {
        name = names.of(code);
      } catch {
        name = undefined;
      }
      if (name && name !== code && !/unknown/i.test(name)) out.push({ code, name });
    }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function GoLive({ org, goProjects }: { org: OrgRef; goProjects: () => void }) {
  return <LiveReview org={org} goProjects={goProjects} />;
}

/* ---------- live dashboard ---------- */

const TIER_WORDS = { starter: "Starter", basic: "Basic", verified: "Verified", enhanced: "Enhanced" } as const;
const usd = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;

/** The business's limits, what's used, and a way to ask for more. */
function LimitsPanel({ org, canAsk }: { org: OrgRef; canAsk: boolean }) {
  const [l, setL] = useState<Limits | null>(null);
  const [asking, setAsking] = useState(false);
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => void api.limits(org.id).then(setL, (e) => setError(errText(e, "Couldn't load your limits."))), [org.id]);
  useEffect(load, [load]);
  if (!l?.level) return <Problem error={error} />;
  const { level } = l;
  const left = Math.max(0, level.monthlyCents - l.usedCents);
  const send = async () => {
    const dollars = Number(amount.replace(/[$,\s]/g, ""));
    if (!Number.isFinite(dollars) || dollars < 1) return setError("Enter the amount you expect in a month, in dollars.");
    setBusy(true);
    setError(null);
    try {
      await api.raiseLimits(org.id, Math.round(dollars * 100), note.trim(), await api.proof());
      setAsking(false);
      load();
    } catch (e) {
      setError(errText(e, "Couldn't send your request."));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="panel stack">
      <div className="row between">
        <h2 className="h2">Limits</h2>
        <span className="badge">{TIER_WORDS[level.tier]}</span>
      </div>
      <dl className="facts">
        <div>
          <dt>One payment</dt>
          <dd>Up to {usd(level.perCheckoutCents)}</dd>
        </div>
        <div>
          <dt>Last 30 days</dt>
          <dd>
            {usd(l.usedCents)} of {usd(level.monthlyCents)}, {usd(left)} left
          </dd>
        </div>
      </dl>
      <Problem error={error} />
      {l.raise ? (
        <p className="notice tone-wait" role="status">
          You asked for {usd(l.raise.monthlyCents)} a month on {when(l.raise.at)}. We'll reply by email.
        </p>
      ) : canAsk && level.tier !== "enhanced" ? (
        asking ? (
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              void send();
            }}
          >
            <Field label="Expected a month, in dollars">{(id, d) => <input id={id} aria-describedby={d} className="input" inputMode="decimal" required value={amount} onChange={(e) => setAmount(e.target.value)} />}</Field>
            <Field label="What you sell and who buys it" hint="We may ask for ID and company documents by email.">
              {(id, d) => <textarea id={id} aria-describedby={d} className="input" required minLength={10} maxLength={1000} rows={3} value={note} onChange={(e) => setNote(e.target.value)} />}
            </Field>
            <div className="row">
              <Button kind="ink" busy={busy} type="submit">
                Send request
              </Button>
              <Button type="button" onClick={() => setAsking(false)}>
                Cancel
              </Button>
            </div>
          </form>
        ) : (
          <div className="row">
            <Button onClick={() => setAsking(true)}>Ask for higher limits</Button>
          </div>
        )
      ) : null}
    </div>
  );
}

const EMPTY: Business = { legalName: "", country: "", website: "", sells: "", monthlyVolume: "", applicantRole: "" };

function LiveReview({ org, goProjects }: { org: OrgRef; goProjects: () => void }) {
  const [review, setReview] = useState<Review | null | undefined>(undefined);
  const [f, setF] = useState<Business>(EMPTY);
  const [busy, setBusy] = useState<"" | "save" | "send">("");
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const places = useMemo(countries, []);
  const canEdit = org.role === "owner" || org.role === "admin";
  const load = useCallback(() => {
    api.review(org.id).then(
      (r) => {
        setReview(r.review);
        if (r.review?.business) setF(r.review.business);
      },
      (e) => setError(errText(e, "Couldn't load your business details.")),
    );
  }, [org.id]);
  useEffect(load, [load]);
  const set = (k: keyof Business) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setF((x) => ({ ...x, [k]: e.target.value }));
  const save = async (submit: boolean) => {
    setBusy(submit ? "send" : "save");
    setError(null);
    try {
      const r = await api.saveReview(org.id, { ...f, website: f.website.trim() }, submit, await api.proof());
      setReview(r.review);
      setEditing(false);
    } catch (e) {
      setError(errText(e, "Couldn't save your details."));
    } finally {
      setBusy("");
    }
  };

  if (review === undefined) return <div className="panel skeleton" aria-busy="true" />;
  const status = review?.status ?? "draft";
  const showForm = canEdit && (status === "draft" || (status === "declined" && editing));
  return (
    <section className="stack">
      <div>
        <h1 className="h1">Business</h1>
        <p className="muted">{status === "approved" ? "Verified." : "You can take live payments now, with no account limits. We may ask for your business details if we need to check a payment."}</p>
      </div>
      {status === "submitted" ? (
        <div className="notice tone-wait" role="status">
          We have your details, sent {when(review?.submittedAt ?? null)}. You keep taking payments while we look. We'll write if we need anything.
        </div>
      ) : status === "approved" ? (
        <div className="banner tone-ok">
          <div className="grow">
            <p className="strong">Your business is verified</p>
            <p>Approved {when(review?.decidedAt ?? null)}.</p>
          </div>
          <Button kind="ink" onClick={goProjects}>
            Projects
          </Button>
        </div>
      ) : null}
      <LimitsPanel org={org} canAsk={canEdit} />
      {status === "declined" ? (
        <div className="banner tone-warn">
          <div className="grow">
            <p className="strong">Live payments are paused</p>
            <p>{review?.note}</p>
          </div>
          {canEdit && !editing ? (
            <Button kind="ink" onClick={() => setEditing(true)}>
              Change and send again
            </Button>
          ) : null}
        </div>
      ) : null}
      <Problem error={error} />
      {showForm ? (
        <form
          className="panel stack"
          onSubmit={(e) => {
            e.preventDefault();
            void save(true);
          }}
        >
          <div>
            <h2 className="h2">Your business details</h2>
            <p className="muted small">Optional. Sending them now means fewer questions if we ever need to check a payment.</p>
          </div>
          <Field label="Legal business name" hint="As registered. If you trade as yourself, your full name.">
            {(id, d) => <input id={id} aria-describedby={d} className="input" required maxLength={120} value={f.legalName} onChange={set("legalName")} autoComplete="organization" />}
          </Field>
          <Field label="Country" hint="Where the business is registered.">
            {(id, d) => (
              <select id={id} aria-describedby={d} className="input" required value={f.country} onChange={set("country")}>
                <option value="">Choose a country</option>
                {places.map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.name}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label="Website" hint="Where your customers will pay.">
            {(id, d) => <input id={id} aria-describedby={d} className="input" required maxLength={300} value={f.website} onChange={set("website")} placeholder="yourshop.com" inputMode="url" />}
          </Field>
          <Field label="What you sell" hint="In a sentence or two, as you'd tell a customer.">
            {(id, d) => <textarea id={id} aria-describedby={d} className="input textarea" required maxLength={500} rows={3} value={f.sells} onChange={set("sells")} />}
          </Field>
          <Field label="Payments you expect">
            {(id) => (
              <select id={id} className="input" required value={f.monthlyVolume} onChange={set("monthlyVolume")}>
                <option value="">Choose a range</option>
                {(site.volumes.length ? site.volumes : Object.keys(VOLUME_WORDS)).map((v) => (
                  <option key={v} value={v}>
                    {VOLUME_WORDS[v] ?? v}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label="Your role" hint="For example Founder, Director or Finance lead.">
            {(id, d) => <input id={id} aria-describedby={d} className="input" required maxLength={60} value={f.applicantRole} onChange={set("applicantRole")} autoComplete="organization-title" />}
          </Field>
          <div className="row end wrap">
            <Button kind="ghost" busy={busy === "save"} disabled={!!busy} onClick={() => void save(false)}>
              Save for later
            </Button>
            <Button kind="ink" type="submit" busy={busy === "send"} disabled={!!busy}>
              Send
            </Button>
          </div>
          <p className="field-hint">You'll confirm with your passkey. Once sent, the details can't change until we've decided.</p>
        </form>
      ) : review?.business ? (
        <div className="panel">
          <dl className="facts">
            <div>
              <dt>Legal name</dt>
              <dd>{review.business.legalName}</dd>
            </div>
            <div>
              <dt>Country</dt>
              <dd>{places.find((c) => c.code === review.business?.country)?.name ?? review.business.country}</dd>
            </div>
            <div>
              <dt>Website</dt>
              <dd className="break">{review.business.website}</dd>
            </div>
            <div>
              <dt>What you sell</dt>
              <dd>{review.business.sells}</dd>
            </div>
            <div>
              <dt>Payments you expect</dt>
              <dd>{VOLUME_WORDS[review.business.monthlyVolume] ?? review.business.monthlyVolume}</dd>
            </div>
          </dl>
        </div>
      ) : !canEdit ? (
        <div className="panel">
          <p className="muted">An owner or admin of your business sends these details.</p>
        </div>
      ) : null}
    </section>
  );
}
