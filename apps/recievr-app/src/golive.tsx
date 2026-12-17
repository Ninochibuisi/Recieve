/**
 * Going live. On the test dashboard: what's done in test, then the way to the
 * live dashboard. On the live dashboard: the business details Recievr checks
 * before real payments, and where that check stands.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, ApiError, cancelled, type Business, type OrgRef, type Review } from "./api";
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
  return site.mode === "live" ? <LiveReview org={org} goProjects={goProjects} /> : <TestProgress org={org} />;
}

/* ---------- test dashboard ---------- */

function TestProgress({ org }: { org: OrgRef }) {
  const [state, setState] = useState<{ projects: number; webhook: boolean; paid: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    (async () => {
      const list = await api.projects(org.id);
      const details = await Promise.all(list.slice(0, 20).map((p) => api.project(org.id, p.id)));
      setState({
        projects: list.length,
        webhook: list.some((p) => !!p.webhookCheckedAt),
        paid: details.some((d) => d.sessions.some((s) => ["paid", "converting", "forwarding", "settled"].includes(s.state))),
      });
    })().catch((e) => setError(errText(e, "Couldn't load your progress.")));
  }, [org.id]);
  const steps = [
    { done: !!state && state.projects > 0, title: "Make a test project", line: "From Projects. It gives you test keys." },
    { done: !!state?.webhook, title: "Check your webhook", line: "Send test event on the project page, and see your server take it." },
    { done: !!state?.paid, title: "Finish a test payment", line: "Start a checkout from your server and pay it in test mode." },
  ];
  return (
    <section className="stack">
      <div>
        <h1 className="h1">Go live</h1>
        <p className="muted">Real payments run on a separate live dashboard with its own sign-in, so nothing in test can ever reach real money. Get your integration working here first.</p>
      </div>
      <Problem error={error} />
      <div className="panel setup">
        <ol className="checks">
          {steps.map((s, i) => (
            <li key={s.title} className={s.done ? "done" : ""}>
              <span className="check-mark" aria-hidden>
                {s.done ? "✓" : i + 1}
              </span>
              <div className="grow stack-sm">
                <p className="strong">{s.title}</p>
                <p className="muted small">{s.line}</p>
              </div>
            </li>
          ))}
          <li>
            <span className="check-mark" aria-hidden>
              4
            </span>
            <div className="grow stack-sm">
              <p className="strong">Open your live account and send your business details</p>
              <p className="muted small">Sign up on the live dashboard with the same email. Tell us who you are and what you sell. We check every business, usually within two working days, and email you when you can take real payments.</p>
              {site.other ? (
                <div className="row">
                  <a className="btn btn-ink btn-sm" href={`${site.other}/signup`}>
                    <span>Open the live dashboard</span>
                  </a>
                </div>
              ) : (
                <p className="muted small">The live dashboard isn't open yet. Ask us for its address.</p>
              )}
            </div>
          </li>
        </ol>
      </div>
    </section>
  );
}

/* ---------- live dashboard ---------- */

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
        <h1 className="h1">{status === "approved" ? "Your business" : "Go live"}</h1>
        <p className="muted">We check every business before it takes real payments. It protects your customers, and it's what lets us keep payments flowing for everyone.</p>
      </div>
      {status === "submitted" ? (
        <div className="notice tone-wait" role="status">
          We have your details, sent {when(review?.submittedAt ?? null)}. We usually decide within two working days and will email you.
        </div>
      ) : status === "approved" ? (
        <div className="banner tone-ok">
          <div className="grow">
            <p className="strong">You can take live payments</p>
            <p>Approved {when(review?.decidedAt ?? null)}. Make a live project to get your live keys.</p>
          </div>
          <Button kind="ink" onClick={goProjects}>
            Make a live project
          </Button>
        </div>
      ) : status === "declined" ? (
        <div className="banner tone-warn">
          <div className="grow">
            <p className="strong">We couldn't approve live payments yet</p>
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
          <h2 className="h2">Your business</h2>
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
              Send for review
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
