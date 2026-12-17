import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api, ApiError, cancelled, setTesting, type Me, type Member, type Delivery, type OrgRef, type PayLink, type Project, type ProjectDetail, type Role } from "./api";
import { store } from "./local";
import { CASES, NewProjectFlow, SetupGuide } from "./setup";
import { GoLive } from "./golive";
import { AuthenticatorCard, PasswordCard } from "./auth";
import { live, site } from "./site";
import { Logo } from "./logo";
import { Button, CodeSheet, Dialog, Field, Problem, Secret, when } from "./ui";

const errText = (e: unknown, fallback: string) => (cancelled(e) ? null : e instanceof ApiError ? e.message : fallback);

const ROLE_WORDS: Record<Role, string> = {
  owner: "Owner",
  admin: "Admin",
  developer: "Developer",
  finance: "Finance",
  viewer: "Viewer",
};
const ROLE_HELP: Record<Role, string> = {
  owner: "Everything, including other owners",
  admin: "Everything except changing owners",
  developer: "Projects and keys",
  finance: "Payouts, and approving other people's",
  viewer: "Can look, can't change anything",
};
const may = (role: Role, what: "projects" | "keys" | "members") =>
  what === "members" ? role === "owner" || role === "admin" : role === "owner" || role === "admin" || role === "developer";

type Tab = "projects" | "golive" | "team" | "security";

/** Test or live, and the way to the other dashboard. Each has its own sign-in. */
/** Live or Test. On the live dashboard, Test is a switch inside the same account; elsewhere it links across. */
export function ModeSwitch({ testing, onTest }: { testing: boolean; onTest?: (on: boolean) => void }) {
  const other = site.other;
  const now: "test" | "live" = testing ? "test" : site.mode;
  const item = (m: "test" | "live") => {
    const label = m === "test" ? "Test" : "Live";
    if (now === m)
      return (
        <span className="mode-on" aria-current="true">
          {label}
        </span>
      );
    if (onTest)
      return (
        <button type="button" className="mode-off" onClick={() => onTest(m === "test")}>
          {label}
        </button>
      );
    return other ? (
      <a className="mode-off" href={other}>
        {label}
      </a>
    ) : null;
  };
  return (
    <span className={`mode-switch is-${now}`} role="group" aria-label="Test or live">
      {item("test")}
      {item("live")}
    </span>
  );
}

export function Dashboard({ me, refresh, onOut }: { me: Me; refresh: () => void; onOut: () => void }) {
  const [orgId, setOrgId] = useState(() => {
    const saved = store.get("recievr.org");
    return me.orgs.find((o) => o.id === saved)?.id ?? me.orgs[0]?.id ?? "";
  });
  const org = me.orgs.find((o) => o.id === orgId) ?? me.orgs[0];
  // On the live dashboard a business starts at Go live until it's approved.
  const [tab, setTab] = useState<Tab>(() => (store.get("recievr.protect") === "security" ? (store.set("recievr.protect", ""), "security") : live() && org && org.review !== "approved" ? "golive" : "projects"));
  // Test mode: the same account, its test projects only. Team, security and business stay on live.
  const [testOrg, setTestOrg] = useState<OrgRef | null>(null);
  const [testing, setTestingState] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);
  const toggleTest = async (on: boolean) => {
    setTestError(null);
    if (!on) {
      setTesting(false);
      site.mode = "live";
      setTestingState(false);
      return;
    }
    setTesting(true);
    site.mode = "test";
    try {
      const tm = await api.me();
      setTestOrg(tm.orgs[0] ?? null);
      setTestingState(true);
      setTab("projects");
    } catch (e) {
      setTesting(false);
      site.mode = "live";
      setTestError(errText(e, "Test mode isn't reachable right now. Try again in a minute."));
    }
  };
  const pick = (id: string) => {
    setOrgId(id);
    store.set("recievr.org", id);
  };
  return (
    <div className="app">
      <header className="bar">
        <div className="bar-in">
          <a className="bar-brand" href="/" aria-label="Recievr dashboard">
            <Logo height={20} />
          </a>
          {me.orgs.length > 1 ? (
            <select className="org-pick" value={org?.id} onChange={(e) => pick(e.target.value)} aria-label="Business">
              {me.orgs.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </select>
          ) : org ? (
            <span className="org-name">{org.name}</span>
          ) : null}
          <ModeSwitch testing={testing} {...(site.testMode ? { onTest: (on: boolean) => void toggleTest(on) } : {})} />
          <span className="grow" />
          <span className="who">{me.email}</span>
          <Button
            kind="ghost"
            className="btn-sm"
            onClick={async () => {
              await api.signOut().catch(() => {});
              onOut();
            }}
          >
            Sign out
          </Button>
        </div>
        <nav className="tabs" aria-label="Sections">
          <div className="tabs-in">
            {(testing ? (["projects"] as const) : (["projects", "golive", "team", "security"] as const)).map((t) => (
              <button key={t} type="button" className={`tab ${tab === t ? "on" : ""}`} aria-current={tab === t ? "page" : undefined} onClick={() => setTab(t)}>
                {t === "projects" ? "Projects" : t === "golive" ? (live() && org?.review === "approved" ? "Business" : "Go live") : t === "team" ? "Team" : "Security"}
              </button>
            ))}
          </div>
        </nav>
      </header>
      <main className="page">
        <Problem error={testError} />
        {testing ? (
          <div className="banner tone-test" role="status">
            <div className="grow">
              <p className="strong">Test mode</p>
              <p>Test keys and test coins only. Your live account is untouched.</p>
            </div>
            <Button kind="ink" onClick={() => void toggleTest(false)}>
              Back to live
            </Button>
          </div>
        ) : (
          <Banners me={me} refresh={refresh} goSecurity={() => setTab("security")} />
        )}
        {testing ? (
          testOrg ? (
            <Projects key="test" org={testOrg} goLive={() => void toggleTest(false)} />
          ) : null
        ) : !org ? (
          <div className="panel">
            <p>You're not part of a business yet. Ask for an invitation, or open one from the email you were sent.</p>
          </div>
        ) : tab === "projects" ? (
          <Projects key="live" org={org} goLive={() => setTab("golive")} />
        ) : tab === "golive" ? (
          <GoLive org={org} goProjects={() => (refresh(), setTab("projects"))} />
        ) : tab === "team" ? (
          <Team org={org} me={me} />
        ) : (
          <Security me={me} refresh={refresh} onOut={onOut} />
        )}
      </main>
    </div>
  );
}

function Banners({ me, refresh, goSecurity }: { me: Me; refresh: () => void; goSecurity: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (me.recovery)
    return (
      <div className="banner tone-bad" role="alert">
        <div className="grow">
          <p className="strong">Someone started recovering this account</p>
          <p>
            They can add a passkey after {when(me.recovery.readyAt)}. Until it ends, keys, addresses and payouts are locked. If this wasn't you, cancel it now.
          </p>
          <Problem error={error} />
        </div>
        <Button
          kind="ink"
          busy={busy}
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              await api.cancelMyRecovery();
              refresh();
            } catch (e) {
              setError(errText(e, "Couldn't cancel it."));
            } finally {
              setBusy(false);
            }
          }}
        >
          Cancel recovery
        </Button>
      </div>
    );
  if (me.holdUntil)
    return (
      <div className="banner tone-warn" role="status">
        <div className="grow">
          <p className="strong">Money changes are paused until {when(me.holdUntil)}</p>
          <p>Keys, payout addresses and payouts unlock 24 hours after a password reset.</p>
        </div>
      </div>
    );
  if (!me.passkeys.length && !me.authenticator) {
    if (store.get("recievr.protect.later") === me.email) return null;
    return (
      <div className="banner tone-warn">
        <div className="grow">
          <p className="strong">Add extra protection (recommended)</p>
          <p>Add a passkey or an authenticator app to your sign-in.</p>
        </div>
        <div className="row wrap">
          <Button kind="ink" onClick={goSecurity}>
            Set it up
          </Button>
          <Button kind="ghost" onClick={() => (store.set("recievr.protect.later", me.email), refresh())}>
            Not now
          </Button>
        </div>
      </div>
    );
  }
  if (me.addSecondPasskey && me.passkeys.length === 1 && !me.authenticator)
    return (
      <div className="banner tone-warn">
        <div className="grow">
          <p className="strong">Add a second passkey</p>
          <p>With only one device, losing it means a 72-hour recovery. A second passkey on your phone or a security key avoids that.</p>
        </div>
        <Button kind="ink" onClick={goSecurity}>
          Add one
        </Button>
      </div>
    );
  return null;
}

/* ---------- projects ---------- */


function Projects({ org, goLive }: { org: OrgRef; goLive: () => void }) {
  const isLive = live();
  const locked = isLive && org.review !== "approved";
  const kind = isLive ? "live" : "test";
  const [list, setList] = useState<Project[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [shown, setShown] = useState<{ title: string; secrets: { label: string; value: string; where: string }[] } | null>(null);
  const [open, setOpen] = useState<Project | null>(null);
  const load = useCallback(() => {
    api.projects(org.id).then(setList, (e) => setError(errText(e, "Couldn't load projects.")));
  }, [org.id]);
  useEffect(load, [load]);
  const canMake = may(org.role, "projects") && !locked;
  if (open) return <ProjectScreen org={org} project={open} onBack={() => setOpen(null)} />;
  return (
    <section className="stack">
      <div className="row between">
        <div>
          <h1 className="h1">Projects</h1>
          <p className="muted">{isLive ? "One project per shop or app, each with its own keys." : "Test projects. No real money moves."}</p>
        </div>
        {canMake && list && list.length > 0 ? (
          <Button kind="ink" onClick={() => setAdding(true)}>
            New {kind} project
          </Button>
        ) : null}
      </div>
      <Problem error={error} />
      {list === null && !error ? <div className="panel skeleton" aria-busy="true" /> : null}
      {locked ? (
        <div className="panel empty">
          <p className="h2">Live projects open after we check your business</p>
          <p className="muted">Send your business details from Go live. We usually decide within two working days, and email you.</p>
          <Button kind="ink" onClick={goLive}>
            Go live
          </Button>
        </div>
      ) : list && list.length === 0 ? (
        <div className="panel empty">
          <p className="h2">Your first {kind} project</p>
          <p className="muted">{isLive ? "Name it, set your payout wallet, get live keys." : "Name it, set a wallet, get test keys."}</p>
          {canMake ? (
            <Button kind="ink" onClick={() => setAdding(true)}>
              Create a {kind} project
            </Button>
          ) : (
            <p className="muted">Ask an owner, admin or developer to create one.</p>
          )}
        </div>
      ) : null}
      {list && list.length > 0 ? (
        <ul className="projects">
          {list.map((p) => (
            <li key={p.id} className="panel project">
              <div className="row between">
                <div>
                  <p className="h2">{p.name}</p>
                  <p className="muted small">
                    {p.domain}
                    {p.useCase ? ` · ${CASES[p.useCase].title}` : ""}
                  </p>
                </div>
                {p.paused ? <span className="badge tone-warn">Paused</span> : <span className="badge">{isLive ? "Live" : "Test"}</span>}
              </div>
              <dl className="facts">
                <div>
                  <dt>Payouts to</dt>
                  <dd className="mono break">{p.settlement.address}</dd>
                </div>
                <div>
                  <dt>Settles in</dt>
                  <dd>
                    {p.settlement.symbol} on {p.settlement.chainName}
                  </dd>
                </div>
                <div>
                  <dt>Key</dt>
                  <dd className="mono">
                    rcsk_{kind}_{p.keyId}…
                  </dd>
                </div>
              </dl>
              <div className="row wrap">
                <Button kind="ink" onClick={() => setOpen(p)}>
                  Payments and payouts
                </Button>
              {may(org.role, "keys") ? (
                <RotateKey
                  org={org.id}
                  project={p}
                  onKey={(apiKey) => setShown({ title: `Your new ${kind} key`, secrets: [{ label: "Secret key", value: apiKey, where: "Put it in your server's settings. The old key stopped working just now." }] })}
                />
              ) : null}
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {adding ? (
        <NewProjectFlow
          org={org.id}
          onClose={() => setAdding(false)}
          onMade={(r) => {
            setAdding(false);
            setShown({
              title: `${r.project.name} is ready`,
              secrets: [
                { label: "Secret key", value: r.apiKey, where: "For your server only. Never put it in a web page or an app." },
                { label: "Webhook signing secret", value: r.webhookSecret, where: "Your server uses it to check that payment updates really come from Recievr." },
              ],
            });
            load();
          }}
        />
      ) : null}
      {shown ? (
        <Dialog title={shown.title}>
          <p className="muted">These are shown once. Copy them now: you can make new ones later, but you can't see these again.</p>
          {shown.secrets.map((s) => (
            <Secret key={s.label} {...s} />
          ))}
          <div className="row end">
            <Button kind="ink" onClick={() => setShown(null)}>
              I've saved them
            </Button>
          </div>
        </Dialog>
      ) : null}
    </section>
  );
}

function RotateKey({ org, project, onKey }: { org: string; project: Project; onKey: (k: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="row">
      <Button
        kind="soft"
        className="btn-sm"
        busy={busy}
        onClick={async () => {
          if (!confirm(`Replace the key for ${project.name}? The current key stops working at once.`)) return;
          setBusy(true);
          setError(null);
          try {
            onKey((await api.rotateKey(org, project.id, await api.proof())).apiKey);
          } catch (e) {
            setError(errText(e, "Couldn't replace the key."));
          } finally {
            setBusy(false);
          }
        }}
      >
        Replace key
      </Button>
      <Problem error={error} />
    </div>
  );
}

/* ---------- team ---------- */

function Team({ org, me }: { org: OrgRef; me: Me }) {
  const [data, setData] = useState<{ members: Member[]; invites: { email: string; role: Role; expiresAt: string }[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("developer");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<string | null>(null);
  const load = useCallback(() => {
    api.members(org.id).then(setData, (e) => setError(errText(e, "Couldn't load the team.")));
  }, [org.id]);
  useEffect(load, [load]);
  const manage = may(org.role, "members");
  const act = async (fn: (proof: string) => Promise<unknown>, fallback: string) => {
    setError(null);
    try {
      await fn(await api.proof());
      load();
    } catch (e) {
      setError(errText(e, fallback));
    }
  };
  const roles: Role[] = org.role === "owner" ? ["owner", "admin", "developer", "finance", "viewer"] : ["admin", "developer", "finance", "viewer"];
  return (
    <section className="stack">
      <div>
        <h1 className="h1">Team</h1>
        <p className="muted">Everyone signs in with their own passkey. Large payouts need a second person to approve them.</p>
      </div>
      <Problem error={error} />
      <ul className="panel rows">
        {data?.members.map((m) => (
          <li key={m.id} className="row between">
            <div className="grow">
              <p className="strong break">
                {m.email}
                {m.email === me.email ? <span className="muted"> (you)</span> : null}
              </p>
              <p className="muted small">{ROLE_HELP[m.role]}</p>
            </div>
            {manage && m.email !== me.email && (m.role !== "owner" || org.role === "owner") ? (
              <div className="row">
                <select className="input input-sm" aria-label={`Role for ${m.email}`} value={m.role} onChange={(e) => void act((p) => api.setRole(org.id, m.id, e.target.value as Role, p), "Couldn't change the role.")}>
                  {(m.role === "owner" || org.role === "owner" ? (["owner", "admin", "developer", "finance", "viewer"] as Role[]) : roles).map((r) => (
                    <option key={r} value={r}>
                      {ROLE_WORDS[r]}
                    </option>
                  ))}
                </select>
                <Button kind="ghost" className="btn-sm" onClick={() => confirm(`Remove ${m.email} from ${org.name}?`) && void act((p) => api.removeMember(org.id, m.id, p), "Couldn't remove them.")}>
                  Remove
                </Button>
              </div>
            ) : (
              <span className="badge">{ROLE_WORDS[m.role]}</span>
            )}
          </li>
        ))}
        {data?.invites.map((i) => (
          <li key={i.email} className="row between">
            <div className="grow">
              <p className="break">{i.email}</p>
              <p className="muted small">Invited as {ROLE_WORDS[i.role]}, until {when(i.expiresAt)}</p>
            </div>
            <span className="badge tone-wait">Invited</span>
          </li>
        ))}
      </ul>
      {manage ? (
        <form
          className="panel stack"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setError(null);
            setSent(null);
            try {
              const r = await api.invite(org.id, email.trim(), role, await api.proof());
              setSent(r.invited);
              setEmail("");
              load();
            } catch (err) {
              setError(errText(err, "Couldn't send the invitation."));
            } finally {
              setBusy(false);
            }
          }}
        >
          <p className="h2">Invite someone</p>
          <div className="grid2">
            <Field label="Email">{(id) => <input id={id} className="input" type="email" required maxLength={254} value={email} onChange={(e) => setEmail(e.target.value)} />}</Field>
            <Field label="Role" hint={ROLE_HELP[role]}>
              {(id, d) => (
                <select id={id} aria-describedby={d} className="input" value={role} onChange={(e) => setRole(e.target.value as Role)}>
                  {roles.map((r) => (
                    <option key={r} value={r}>
                      {ROLE_WORDS[r]}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          </div>
          {sent ? (
            <div className="notice tone-ok" role="status">
              Invitation sent to {sent}. It works for 7 days, only for that address.
            </div>
          ) : null}
          <div className="row end">
            <Button kind="ink" busy={busy} type="submit">
              Send invitation
            </Button>
          </div>
        </form>
      ) : null}
    </section>
  );
}

/* ---------- security ---------- */

function Security({ me, refresh, onOut }: { me: Me; refresh: () => void; onOut: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [contact, setContact] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const run = async (key: string, fn: () => Promise<void>, fallback: string) => {
    setBusy(key);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errText(e, fallback));
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="stack">
      <div>
        <h1 className="h1">Security</h1>
        <p className="muted">Each change here asks you to confirm it's you first.</p>
      </div>
      <Problem error={error} />
      <PasswordCard me={me} refresh={refresh} Card={Card} />
      <AuthenticatorCard me={me} refresh={refresh} Card={Card} />
      <Card title="Passkeys" note={me.passkeys.length ? "Sign in with any of these. Keep at least two, on different devices." : "Recommended. Sign in with your face, fingerprint or device PIN."}>
        <ul className="rows">
          {me.passkeys.map((p) => (
            <li key={p.id} className="row between">
              <div className="grow">
                <p className="strong">{p.name}</p>
                <p className="muted small">
                  Added {when(p.createdAt)}, last used {when(p.lastUsedAt)}
                  {p.backedUp ? ", synced to your other devices" : ""}
                </p>
              </div>
              {me.passkeys.length > 1 || me.password ? (
                <Button kind="ghost" className="btn-sm" busy={busy === p.id} onClick={() => confirm(`Remove "${p.name}"? Sessions on other devices end.`) && void run(p.id, async () => (await api.removePasskey(p.id, await api.proof()), refresh()), "Couldn't remove it.")}>
                  Remove
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
        <Button kind="ink" busy={busy === "add"} onClick={() => void run("add", async () => (await api.addPasskey(await api.proof()), refresh()), "Couldn't add the passkey.")}>
          Add a passkey
        </Button>
      </Card>

      <Card title="Recovery codes" note={`${me.recoveryCodesLeft} of 10 left. Use one with your email if you lose your devices.`}>
        {codes ? <CodeSheet codes={codes} /> : null}
        <Button kind="soft" busy={busy === "codes"} onClick={() => confirm("Make new recovery codes? The old ones stop working.") && void run("codes", async () => (setCodes((await api.newRecoveryCodes(await api.proof())).codes), refresh()), "Couldn't make new codes.")}>
          Make new codes
        </Button>
      </Card>

      <Card title="Recovery contact" note="A second address that hears about any recovery on your account and can cancel it.">
        <p className="muted small">Now: {me.recoveryContact ?? "none"}</p>
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            void run("contact", async () => (await api.setRecoveryContact(contact.trim() || null, await api.proof()), setContact(""), refresh()), "Couldn't save it.");
          }}
        >
          <input className="input grow" type="email" aria-label="Recovery contact email" maxLength={254} value={contact} onChange={(e) => setContact(e.target.value)} placeholder="someone@yourshop.com" />
          <Button kind="soft" busy={busy === "contact"} type="submit">
            {contact.trim() ? "Save" : "Remove"}
          </Button>
        </form>
      </Card>

      <Card title="Sessions" note="Signed in somewhere you shouldn't be? End every session, this one included.">
        <Button kind="danger" busy={busy === "out"} onClick={() => void run("out", async () => (await api.signOutEverywhere(), onOut()), "Couldn't sign out everywhere.")}>
          Sign out everywhere
        </Button>
      </Card>
    </section>
  );
}

function Card({ title, note, children }: { title: string; note: string; children: ReactNode }) {
  return (
    <div className="panel stack">
      <div>
        <p className="h2">{title}</p>
        <p className="muted small">{note}</p>
      </div>
      {children}
    </div>
  );
}

/* ---------- one project: payments, balances, payouts ---------- */

const PAYMENT_STATE: Record<string, { label: string; tone: string }> = {
  open: { label: "Waiting for the customer", tone: "idle" },
  awaiting_payment: { label: "Waiting for payment", tone: "idle" },
  confirming: { label: "Confirming", tone: "wait" },
  paid: { label: "Paid", tone: "ok" },
  converting: { label: "Paid, converting", tone: "ok" },
  forwarding: { label: "Paid, sending to you", tone: "ok" },
  settled: { label: "Paid", tone: "ok" },
  underpaid: { label: "Paid too little", tone: "warn" },
  expired: { label: "Expired", tone: "idle" },
  held: { label: "Held for review", tone: "warn" },
  refunded: { label: "Refunded", tone: "idle" },
  failed: { label: "Needs a person", tone: "bad" },
};
const PAYOUT_STATE: Record<string, { label: string; tone: string }> = {
  pending_approval: { label: "Waiting for approval", tone: "wait" },
  queued: { label: "Queued", tone: "wait" },
  sent: { label: "Sent", tone: "wait" },
  confirmed: { label: "Arrived", tone: "ok" },
  failed: { label: "Failed", tone: "bad" },
  cancelled: { label: "Cancelled", tone: "idle" },
};
const usd = (cents: number) => (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
/** A token amount from base units, without floating point: 1234500 with 6 decimals is 1.2345. */
function tokens(v: string, decimals: number | null): string {
  if (decimals === null || !/^\d+$/.test(v)) return v;
  const s = v.padStart(decimals + 1, "0");
  const whole = s.slice(0, s.length - decimals).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = s.slice(s.length - decimals).replace(/0+$/, "");
  return frac ? `${whole}.${frac.slice(0, 6)}` : whole;
}
function StateTag({ map, state }: { map: Record<string, { label: string; tone: string }>; state: string }) {
  const s = map[state] ?? { label: state.replace(/_/g, " "), tone: "idle" };
  return <span className={`badge tone-${s.tone}`}>{s.label}</span>;
}

function ProjectScreen({ org, project: initial, onBack }: { org: OrgRef; project: Project; onBack: () => void }) {
  const [project, setProject] = useState(initial);
  const [d, setD] = useState<ProjectDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [apiBase, setApiBase] = useState<string>("");
  const [networks, setNetworks] = useState<{ id: string; name: string }[]>([]);
  const load = useCallback(() => {
    api.project(org.id, project.id).then((r) => (setD(r), setProject(r.project)), (e) => setError(errText(e, "Couldn't load this project.")));
  }, [org.id, project.id]);
  useEffect(() => {
    load();
    api.options().then((o) => (setApiBase(o.publicUrl ?? ""), setNetworks(o.networks ?? [])), () => {});
    // Payments change while the page is open; a quiet refresh every 15 seconds keeps it current.
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [load]);
  const paid = d ? d.sessions.filter((s) => ["paid", "converting", "forwarding", "settled"].includes(s.state)) : [];
  return (
    <section className="stack">
      <div>
        <button type="button" className="link back" onClick={onBack}>
          ← All projects
        </button>
        <div className="row between">
          <div>
            <h1 className="h1">{project.name}</h1>
            <p className="muted">{project.domain}</p>
          </div>
          {project.paused ? <span className="badge tone-warn">Paused</span> : <span className="badge">{live() ? "Live" : "Test"}</span>}
        </div>
      </div>
      <Problem error={error} />
      {d === null && !error ? <div className="panel skeleton" aria-busy="true" /> : null}
      {d ? (
        <>
          <div className="stats">
            <div className="panel stat">
              <p className="muted small">Paid, recent</p>
              <p className="stat-v">{usd(paid.reduce((t, s) => t + s.amountCents, 0))}</p>
              <p className="muted small">
                {paid.length} payment{paid.length === 1 ? "" : "s"}
              </p>
            </div>
            <div className="panel stat">
              <p className="muted small">Pays out to</p>
              <p className="mono break small">{project.settlement.address}</p>
              <p className="muted small">
                {project.settlement.symbol} on {project.settlement.chainName}
              </p>
            </div>
          </div>

          <SetupGuide org={org.id} project={project} paidCount={paid.length} canDevelop={may(org.role, "projects")} canKeys={may(org.role, "keys")} apiBase={apiBase} onProject={setProject} />

          {d.sessions.length === 0 ? null : (
            <div className="panel">
              <h2 className="h2">Payments</h2>
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Order</th>
                    <th scope="col" className="num">
                      Amount
                    </th>
                    <th scope="col">Status</th>
                    <th scope="col">When</th>
                  </tr>
                </thead>
                <tbody>
                  {d.sessions.map((s) => (
                    <tr key={s.id}>
                      <td className="mono break">{s.reference}</td>
                      <td className="num">{usd(s.amountCents)}</td>
                      <td>
                        <StateTag map={PAYMENT_STATE} state={s.state} />
                      </td>
                      <td className="muted">{when(s.createdAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {d.balances.length > 0 ? (
            <div className="panel">
              <h2 className="h2">Held for payouts</h2>
              <p className="muted small">Money from payments that waits in your company wallet until you pay it out.</p>
              <ul className="rows">
                {d.balances.map((b) => (
                  <li key={`${b.chain}:${b.symbol}`} className="row between">
                    <span>
                      {b.symbol} on {b.chainName}
                    </span>
                    <span className="num">
                      {tokens(b.available, b.decimals)} available
                      {b.reserved !== "0" ? <span className="muted"> · {tokens(b.reserved, b.decimals)} on the way out</span> : null}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {d.payouts.length > 0 ? (
            <div className="panel">
              <h2 className="h2">Payouts</h2>
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Reference</th>
                    <th scope="col" className="num">
                      Amount
                    </th>
                    <th scope="col">To</th>
                    <th scope="col">Status</th>
                    <th scope="col">When</th>
                  </tr>
                </thead>
                <tbody>
                  {d.payouts.map((p) => (
                    <tr key={p.id}>
                      <td className="mono break">{p.reference}</td>
                      <td className="num">{p.amountCents === null ? `${p.symbol}` : usd(p.amountCents)}</td>
                      <td className="mono">{p.to.length > 16 ? `${p.to.slice(0, 8)}…${p.to.slice(-6)}` : p.to}</td>
                      <td>
                        <StateTag map={PAYOUT_STATE} state={p.status} />
                      </td>
                      <td className="muted">{when(p.createdAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}

          <PaymentLinks org={org.id} project={project} canMake={may(org.role, "projects")} />

          {may(org.role, "projects") ? <WebhookLog org={org.id} project={project} /> : null}

          {may(org.role, "projects") && networks.length ? <CheckoutSettings org={org.id} project={project} networks={networks} onProject={setProject} /> : null}
        </>
      ) : null}
    </section>
  );
}

const MINUTES = [15, 30, 60, 120, 360, 1440];
const minutesWords = (m: number) => (m < 60 ? `${m} minutes` : m === 60 ? "1 hour" : m === 1440 ? "1 day" : `${m / 60} hours`);

/** What customers see and can pay with at this project's checkout. */
function CheckoutSettings({ org, project, networks, onProject }: { org: string; project: Project; networks: { id: string; name: string }[]; onProject: (p: Project) => void }) {
  const cur = project.settings;
  const [picked, setPicked] = useState<string[]>(cur.networks ?? networks.map((n) => n.id));
  const [minutes, setMinutes] = useState(cur.checkoutMinutes ?? 60);
  const [color, setColor] = useState(cur.color ?? "#111111");
  const [customerFee, setCustomerFee] = useState(cur.customerPaysFee);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const toggle = (id: string) => (setSaved(false), setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id])));
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const all = picked.length === networks.length;
      const r = await api.saveSettings(org, project.id, { ...(all ? {} : { networks: picked }), checkoutMinutes: minutes, color, customerPaysFee: customerFee });
      onProject(r.project);
      setSaved(true);
    } catch (e) {
      setError(errText(e, "Couldn't save the settings."));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="panel stack"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <h2 className="h2">Checkout</h2>
      <fieldset className="stack-sm">
        <legend className="muted small">Networks customers can pay on</legend>
        <div className="checks-inline">
          {networks.map((n) => (
            <label key={n.id} className="check">
              <input type="checkbox" checked={picked.includes(n.id)} onChange={() => toggle(n.id)} />
              <span>{n.name}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <div className="row">
        <Field label="Open for">
          {(id, d) => (
            <select id={id} aria-describedby={d} className="input" value={minutes} onChange={(e) => (setSaved(false), setMinutes(Number(e.target.value)))}>
              {MINUTES.map((m) => (
                <option key={m} value={m}>
                  {minutesWords(m)}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Accent colour">{(id, d) => <input id={id} aria-describedby={d} type="color" className="input color" value={color} onChange={(e) => (setSaved(false), setColor(e.target.value))} />}</Field>
      </div>
      <fieldset className="stack-sm">
        <legend className="muted small">Service fee</legend>
        <label className="check">
          <input type="radio" name="fee" checked={!customerFee} onChange={() => (setSaved(false), setCustomerFee(false))} />
          <span>You pay it</span>
        </label>
        <label className="check">
          <input type="radio" name="fee" checked={customerFee} onChange={() => (setSaved(false), setCustomerFee(true))} />
          <span>Your customer pays it, added to the price</span>
        </label>
      </fieldset>
      <Problem error={error} />
      <div className="row">
        <Button kind="ink" busy={busy} type="submit" disabled={!picked.length}>
          Save
        </Button>
        {saved ? <span className="muted small" role="status">Saved</span> : null}
      </div>
    </form>
  );
}

/** Links to share for a fixed amount, and invoices for one payment. */
function PaymentLinks({ org, project, canMake }: { org: string; project: Project; canMake: boolean }) {
  const [links, setLinks] = useState<PayLink[] | null>(null);
  const [making, setMaking] = useState(false);
  const [once, setOnce] = useState(false);
  const [label, setLabel] = useState("");
  const [amount, setAmount] = useState("");
  const [reference, setReference] = useState("");
  const [busy, setBusy] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string>("");
  const load = useCallback(() => void api.links(org, project.id).then((r) => setLinks(r.links), (e) => setError(errText(e, "Couldn't load your links."))), [org, project.id]);
  useEffect(load, [load]);
  const make = async () => {
    const dollars = Number(amount.replace(/[$,\s]/g, ""));
    if (!Number.isFinite(dollars) || dollars < 1) return setError("Enter an amount of at least $1.");
    setBusy("make");
    setError(null);
    try {
      await api.makeLink(org, project.id, { amountCents: Math.round(dollars * 100), label: label.trim(), ...(reference.trim() ? { reference: reference.trim() } : {}), once });
      setMaking(false);
      setLabel("");
      setAmount("");
      setReference("");
      load();
    } catch (e) {
      setError(errText(e, "Couldn't make the link."));
    } finally {
      setBusy("");
    }
  };
  const toggle = async (l: PayLink) => {
    setBusy(l.id);
    try {
      await api.setLinkActive(org, project.id, l.id, !l.active);
      load();
    } catch (e) {
      setError(errText(e, "Couldn't change the link."));
    } finally {
      setBusy("");
    }
  };
  const copy = (l: PayLink) => void navigator.clipboard?.writeText(l.url).then(() => (setCopied(l.id), setTimeout(() => setCopied(""), 2000)));
  if (links === null) return error ? <Problem error={error} /> : null;
  return (
    <div className="panel stack">
      <div className="row between">
        <h2 className="h2">Payment links</h2>
        {canMake && !making ? (
          <Button onClick={() => setMaking(true)}>New link</Button>
        ) : null}
      </div>
      {making ? (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void make();
          }}
        >
          <div className="seg" role="radiogroup" aria-label="Kind">
            <button type="button" role="radio" aria-checked={!once} className={once ? "seg-b" : "seg-b on"} onClick={() => setOnce(false)}>
              Payment link
            </button>
            <button type="button" role="radio" aria-checked={once} className={once ? "seg-b on" : "seg-b"} onClick={() => setOnce(true)}>
              Invoice
            </button>
          </div>
          <p className="muted small">{once ? "Paid once. Send it to one customer." : "Share anywhere. Every visitor pays separately."}</p>
          <Field label={once ? "What it's for" : "What they're paying for"}>{(id, d) => <input id={id} aria-describedby={d} className="input" required maxLength={120} value={label} onChange={(e) => setLabel(e.target.value)} />}</Field>
          <div className="row">
            <Field label="Amount, dollars">{(id, d) => <input id={id} aria-describedby={d} className="input" inputMode="decimal" required value={amount} onChange={(e) => setAmount(e.target.value)} />}</Field>
            {once ? <Field label="Invoice number">{(id, d) => <input id={id} aria-describedby={d} className="input" maxLength={100} value={reference} onChange={(e) => setReference(e.target.value)} />}</Field> : null}
          </div>
          <div className="row">
            <Button kind="ink" type="submit" busy={busy === "make"}>
              {once ? "Make invoice" : "Make link"}
            </Button>
            <Button type="button" onClick={() => setMaking(false)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : null}
      <Problem error={error} />
      {links.length ? (
        <ul className="rows">
          {links.map((l) => (
            <li key={l.id} className="row between">
              <div className="grow">
                <p className="strong">
                  {l.label} <span className="muted">· {usd(l.amountCents)}</span>
                </p>
                <p className="muted small">
                  {l.once ? "Invoice" : "Payment link"} · opened {l.opened} {l.opened === 1 ? "time" : "times"}
                  {l.active ? "" : " · off"}
                </p>
              </div>
              <div className="row">
                {l.active ? (
                  <Button kind="soft" className="btn-sm" onClick={() => copy(l)}>
                    {copied === l.id ? "Copied" : "Copy link"}
                  </Button>
                ) : null}
                {canMake ? (
                  <Button kind="ghost" className="btn-sm" busy={busy === l.id} onClick={() => void toggle(l)}>
                    {l.active ? "Turn off" : "Turn on"}
                  </Button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      ) : !making ? (
        <p className="muted small">No links yet.</p>
      ) : null}
    </div>
  );
}

const DELIVERY: Record<Delivery["status"], { label: string; tone: string }> = {
  delivered: { label: "Delivered", tone: "ok" },
  pending: { label: "Retrying", tone: "wait" },
  dead: { label: "Gave up", tone: "warn" },
};

/** Every update sent to this project's webhook: how it went, and a way to send one again. */
function WebhookLog({ org, project }: { org: string; project: Project }) {
  const [list, setList] = useState<Delivery[] | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => void api.webhooks(org, project.id).then((r) => setList(r.deliveries), (e) => setError(errText(e, "Couldn't load the webhook log."))), [org, project.id]);
  useEffect(load, [load]);
  const resend = async (d: Delivery) => {
    setBusy(d.id);
    setError(null);
    try {
      await api.resendWebhook(org, project.id, d.id);
      load();
    } catch (e) {
      setError(errText(e, "Couldn't send it again."));
    } finally {
      setBusy("");
    }
  };
  if (!list || !list.length) return error ? <Problem error={error} /> : null;
  return (
    <div className="panel stack">
      <h2 className="h2">Webhook log</h2>
      <Problem error={error} />
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Event</th>
            <th scope="col">Status</th>
            <th scope="col">When</th>
            <th scope="col">
              <span className="sr-only">Action</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {list.map((d) => (
            <tr key={d.id}>
              <td>
                <span className="mono">{d.type}</span>
                {d.problem ? <p className="muted small">{d.problem}</p> : null}
              </td>
              <td>
                <span className={`badge tone-${DELIVERY[d.status].tone}`}>{DELIVERY[d.status].label}</span>
                {d.attempts > 1 ? <span className="muted small"> {d.attempts} tries</span> : null}
              </td>
              <td className="muted">{when(d.createdAt)}</td>
              <td className="num">
                <Button kind="ghost" className="btn-sm" busy={busy === d.id} onClick={() => void resend(d)}>
                  Send again
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
