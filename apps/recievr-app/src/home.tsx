/** Home: what came in, the two ways to take the next payment, and the latest ones. */
import { useEffect, useState } from "react";
import { api, type Limits, type OrgRef, type Project, type ProjectDetail } from "./api";
import { useKept } from "./cache";
import { Icon } from "./icons";
import { Rolling } from "./live";
import { store } from "./local";
import { FirstNeed, type Need } from "./needs";
import { Art, finish } from "./shop-card";
import { Blank, Money, PayGhosts, PayList } from "./pay-list";
import { live } from "./site";
import { Problem } from "./ui";
import { DAY, may, PAID, usd, WAITING } from "./words";

type Loaded = { project: Project; detail: ProjectDetail | null };
const TALL = 6;

/** Fourteen days, each a stack of the blocks the logo is drawn in. Today is lime. */
function Blocks({ days, hidden }: { days: { from: number; cents: number }[]; hidden: boolean }) {
  const peak = Math.max(...days.map((d) => d.cents), 1);
  return (
    <ol className="blocks" aria-label="Received per day, last 14 days">
      {days.map((d, i) => {
        const label = new Date(d.from).toLocaleDateString("en-US", { month: "short", day: "numeric" });
        const on = d.cents ? Math.max(1, Math.round((d.cents / peak) * TALL)) : 0;
        return (
          <li key={d.from} className={i === days.length - 1 ? "today" : undefined} title={hidden ? label : `${label}: ${usd(d.cents)}`}>
            <svg viewBox={`0 0 10 ${TALL * 12 - 2}`} aria-hidden>
              {Array.from({ length: TALL }, (_, k) => (
                <rect key={k} x="0" y={(TALL - 1 - k) * 12} width="10" height="10" rx="2.4" className={k < on ? "lit" : undefined} />
              ))}
            </svg>
            <span className="sr-only">
              {label}: {hidden ? "hidden" : usd(d.cents)}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

export function Home({ org, testing, list }: { org: OrgRef; testing: boolean; list: Need[] }) {
  const locked = live() && !testing && org.review === "declined";
  const { data: all, error } = useKept<Loaded[]>(
    `home:${org.id}`,
    async () => {
      const ps = await api.projects(org.id);
      const details = await Promise.all(ps.slice(0, 20).map((p) => api.project(org.id, p.id).catch(() => null)));
      return ps.map((p, i) => ({ project: p, detail: details[i] ?? null }));
    },
    "Couldn't load your projects.",
  );
  const [limits, setLimits] = useState<Limits | null>(null);
  const [hidden, setHidden] = useState(() => store.get("recievr.hide") === "1");
  useEffect(() => {
    if (live() && !testing) api.limits(org.id).then(setLimits, () => {});
  }, [org.id, org.review, testing]);

  const payments = (all ?? []).flatMap((r) => (r.detail?.sessions ?? []).map((s) => ({ ...s, project: r.project })));
  payments.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const since = Date.now() - 30 * DAY;
  const paid = payments.filter((s) => PAID.includes(s.state) && Date.parse(s.createdAt) >= since);
  const waiting = payments.filter((s) => WAITING.includes(s.state)).length;
  const total = paid.reduce((t, s) => t + s.amountCents, 0);
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const days = Array.from({ length: 14 }, (_, i) => {
    const from = new Date(start);
    from.setDate(from.getDate() - 13 + i);
    const to = new Date(from);
    to.setDate(to.getDate() + 1);
    return { from: from.getTime(), cents: paid.filter((s) => Date.parse(s.createdAt) >= from.getTime() && Date.parse(s.createdAt) < to.getTime()).reduce((t, s) => t + s.amountCents, 0) };
  });
  const shop = all?.[0]?.project;
  const canLink = !locked && !!shop && may(org.role, "projects");
  const canTake = !locked && !!shop && ["owner", "admin", "finance", "cashier"].includes(org.role);
  const hide = () => {
    store.set("recievr.hide", hidden ? "" : "1");
    setHidden(!hidden);
  };
  const n = (v: number) => (all ? <Rolling value={v} /> : <span className="ghost" style={{ width: 28, height: 18 }} />);

  return (
    <section className="home">
      <h1 className="sr-only">Home</h1>
      <div className="home-main">
      <div className="wallet">
        {all?.length ? (
          <ul className="wallet-cards" aria-label="Your projects">
            {all.slice(0, 3).map(({ project: p }) => {
              const f = finish(p);
              return (
                <li key={p.id}>
                  <a {...f} className={`${f.className} wallet-card`} href={`#/projects/${p.id}`} data-thing={p.id}>
                    <Art id={p.id} />
                    <span className="wallet-name">{p.name}</span>
                    <span className="wallet-in">{p.paused ? "Paused" : p.settlement.symbol}</span>
                  </a>
                </li>
              );
            })}
          </ul>
        ) : null}
      <div className="hero">
        <div className="hero-top">
          <p className="hero-k">Received, 30 days</p>
          <button type="button" className="hero-eye" onClick={hide} aria-label={hidden ? "Show amounts" : "Hide amounts"}>
            {hidden ? Icon.eyeOff : Icon.eye}
          </button>
        </div>
        <p className="hero-v num">{!all ? <span className="ghost on-ink" style={{ width: 190, height: 46 }} /> : hidden ? "••••••" : <Rolling value={total} show={(v) => <Money cents={v} />} />}</p>
        {canLink || canTake ? (
          <div className="hero-do">
            {canTake ? (
              <a className="btn btn-light" href={`#/projects/${shop.id}/till`}>
                {Icon.till}
                <span>Charge</span>
              </a>
            ) : null}
            {canLink ? (
              <a className="btn btn-ghost-ink" href={`#/projects/${shop.id}/links?new`}>
                {Icon.link}
                <span>New link</span>
              </a>
            ) : null}
          </div>
        ) : null}
      </div>
      </div>

      <div className="slip chart">
        <div className="slip-card">
          <h2 className="h2">Last 14 days</h2>
          <Blocks days={hidden ? days.map((d) => ({ ...d, cents: 0 })) : days} hidden={hidden} />
        </div>
        <dl className="slip-foot facts-row">
          <div>
            <dt>Sales</dt>
            <dd>{n(paid.length)}</dd>
          </div>
          <div>
            <dt>Waiting</dt>
            <dd>{n(waiting)}</dd>
          </div>
          <div>
            {limits?.level ? (
              <>
                <dt>Limit left</dt>
                <dd>{usd(Math.max(0, limits.level.monthlyCents - limits.usedCents)).replace(/\.\d\d$/, "")}</dd>
              </>
            ) : (
              <>
                <dt>Projects</dt>
                <dd>{n(all?.length ?? 0)}</dd>
              </>
            )}
          </div>
        </dl>
      </div>
      </div>

      <div className="home-side">
        <FirstNeed list={list} />
        {all && !locked ? <GetStarted org={org} all={all} paid={paid.length > 0} /> : null}
        <Problem error={error} />
        <div className="panel latest">
          <div className="panel-head">
            <h2 className="h2">Latest payments</h2>
            {payments.length ? (
              <a className="more-link" href="#/payments">
                All
                {Icon.chevron}
              </a>
            ) : null}
          </div>
          {!all ? error ? null : <PayGhosts /> : payments.length ? <PayList rows={payments.slice(0, 8)} {...(all.length > 1 ? { side: (r) => r.project.name } : {})} /> : <Blank title="No payments yet" text="They show up here the moment they're paid." />}
        </div>
      </div>
    </section>
  );
}

/** The first steps, until they're all done: a project, a server that hears from us, a first payment. */
function GetStarted({ org, all, paid }: { org: OrgRef; all: Loaded[]; paid: boolean }) {
  const first = all[0]?.project;
  const selling = all.length > 0 && all.every((r) => r.project.useCase === "sales" && !r.project.webhookUrl);
  const steps = [
    { done: all.length > 0, title: "Set up your shop", text: "Pick a use and add your wallet.", href: "#/projects?new", action: "Start", needs: "projects" as const },
    // Only someone connecting a website is asked about a server.
    ...(first && !selling ? [{ done: all.some((r) => !!r.project.webhookCheckedAt), title: "Connect your server", text: "Add your key, then send a test.", href: `#/projects/${first.id}/developers`, action: "Open Developers", needs: "projects" as const }] : []),
    { done: paid, title: "Get your first payment", text: selling ? "Make a page and share it." : first ? "From your server, or with a link." : "With a link, an invoice or your website.", href: first ? `#/projects/${first.id}/links?new` : "#/projects", action: selling ? "Make a sale page" : "Make a payment link", needs: "projects" as const },
  ];
  const left = steps.filter((x) => !x.done).length;
  if (left === 0) return null;
  const next = steps.findIndex((x) => !x.done);
  return (
    <div className="panel start-card">
      <div className="panel-head">
        <h2 className="h2">Get started</h2>
        <span className="muted small">
          {steps.length - left} of {steps.length} done
        </span>
      </div>
      <ol className="start">
        {steps.map((x, i) => (
          <li key={x.title} className={x.done ? "done" : i === next ? "now" : undefined}>
            <span className="check-mark" aria-hidden>
              {x.done ? "✓" : i + 1}
            </span>
            <div className="grow">
              <p className="strong">{x.title}</p>
              <p className="muted small">{x.text}</p>
            </div>
            {!x.done && may(org.role, x.needs) && (i === 0 || all.length > 0) ? (
              <a className={`btn btn-sm ${i === next ? "btn-ink" : "btn-soft"}`} href={x.href}>
                {x.action}
              </a>
            ) : null}
          </li>
        ))}
      </ol>
    </div>
  );
}

