import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api, ApiError, cancelled, type Me, type Member, type OrgRef, type Project, type ProjectDetail, type Role } from "./api";
import { referral, store } from "./local";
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

type Tab = "projects" | "team" | "security";

export function Dashboard({ me, refresh, onOut }: { me: Me; refresh: () => void; onOut: () => void }) {
  const [orgId, setOrgId] = useState(() => {
    const saved = store.get("recievr.org");
    return me.orgs.find((o) => o.id === saved)?.id ?? me.orgs[0]?.id ?? "";
  });
  const org = me.orgs.find((o) => o.id === orgId) ?? me.orgs[0];
  const [tab, setTab] = useState<Tab>("projects");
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
          <span className="mode-tag">Test mode</span>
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
            {(["projects", "team", "security"] as const).map((t) => (
              <button key={t} type="button" className={`tab ${tab === t ? "on" : ""}`} aria-current={tab === t ? "page" : undefined} onClick={() => setTab(t)}>
                {t === "projects" ? "Projects" : t === "team" ? "Team" : "Security"}
              </button>
            ))}
          </div>
        </nav>
      </header>
      <main className="page">
        <Banners me={me} refresh={refresh} goSecurity={() => setTab("security")} />
        {!org ? (
          <div className="panel">
            <p>You're not part of a business yet. Ask for an invitation, or open one from the email you were sent.</p>
          </div>
        ) : tab === "projects" ? (
          <Projects org={org} />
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
  if (me.addSecondPasskey)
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

type Options = Awaited<ReturnType<typeof api.options>>;

function Projects({ org }: { org: OrgRef }) {
  const [list, setList] = useState<Project[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [shown, setShown] = useState<{ title: string; secrets: { label: string; value: string; where: string }[] } | null>(null);
  const [open, setOpen] = useState<Project | null>(null);
  const load = useCallback(() => {
    api.projects(org.id).then(setList, (e) => setError(errText(e, "Couldn't load projects.")));
  }, [org.id]);
  useEffect(load, [load]);
  const canMake = may(org.role, "projects");
  if (open) return <ProjectScreen org={org} project={open} onBack={() => setOpen(null)} />;
  return (
    <section className="stack">
      <div className="row between">
        <div>
          <h1 className="h1">Projects</h1>
          <p className="muted">Each project is a shop or app that takes payments, with its own keys. Everything here is in test mode: no real money moves.</p>
        </div>
        {canMake && list && list.length > 0 ? (
          <Button kind="ink" onClick={() => setAdding(true)}>
            New test project
          </Button>
        ) : null}
      </div>
      <Problem error={error} />
      {list === null && !error ? <div className="panel skeleton" aria-busy="true" /> : null}
      {list && list.length === 0 ? (
        <div className="panel empty">
          <p className="h2">Your first test project</p>
          <p className="muted">Name your shop, say where its payouts should go, and you'll get test keys to start taking test payments.</p>
          {canMake ? (
            <Button kind="ink" onClick={() => setAdding(true)}>
              Create a test project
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
                  <p className="muted small">{p.domain}</p>
                </div>
                {p.paused ? <span className="badge tone-warn">Paused</span> : <span className="badge">Test</span>}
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
                  <dd className="mono">rcsk_test_{p.keyId}…</dd>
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
                  onKey={(apiKey) => setShown({ title: "Your new test key", secrets: [{ label: "Secret key", value: apiKey, where: "Put it in your server's settings. The old key stopped working just now." }] })}
                />
              ) : null}
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {adding ? (
        <NewProject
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

function NewProject({ org, onClose, onMade }: { org: string; onClose: () => void; onMade: (r: Awaited<ReturnType<typeof api.createProject>>) => void }) {
  const [opts, setOpts] = useState<Options | null>(null);
  const [f, setF] = useState({ name: "", domain: "", webhookUrl: "", asset: "", address: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.options().then((o) => {
      setOpts(o);
      // USDC on Base first: low fees, and the network most shops start on.
      const first = o.settlement.find((a) => a.chain === "base" && a.symbol === "USDC") ?? o.settlement[0];
      setF((x) => ({ ...x, asset: x.asset || `${first?.chain}:${first?.symbol}` }));
    }, (e) => setError(errText(e, "Couldn't load the networks.")));
  }, []);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF((x) => ({ ...x, [k]: e.target.value }));
  const domain = f.domain.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  const chain = f.asset.split(":")[0] ?? "";
  const shape = chain === "tron" ? { hint: "A Tron address, starting with T.", holder: "T…" } : chain === "solana" ? { hint: "A Solana address.", holder: "" } : { hint: "An address starting with 0x.", holder: "0x…" };
  return (
    <Dialog title="New test project" onClose={onClose}>
      <form
        className="stack"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            const [chain = "", symbol = ""] = f.asset.split(":");
            const ref = referral();
            const r = await api.createProject(
              org,
              { name: f.name.trim(), domain, webhookUrl: f.webhookUrl.trim() || `https://${domain}/recievr/webhook`, allowedOrigins: [`https://${domain}`], chain, symbol, address: f.address.trim(), ...(ref ? { referralCode: ref } : {}) },
              await api.proof(),
            );
            if (ref) store.set("recievr.ref", null);
            onMade(r);
          } catch (err) {
            setError(errText(err, "Couldn't create the project."));
          } finally {
            setBusy(false);
          }
        }}
      >
        <Field label="Name">{(id) => <input id={id} className="input" required maxLength={80} value={f.name} onChange={set("name")} placeholder="Northwind Audio" autoFocus />}</Field>
        <Field label="Website" hint="Shown to customers at checkout, so they know who they're paying.">
          {(id, d) => <input id={id} aria-describedby={d} className="input" required maxLength={253} value={f.domain} onChange={set("domain")} placeholder="northwind.example" inputMode="url" />}
        </Field>
        <Field label="Webhook address" hint="Where Recievr tells your server about payments. You can leave it for now.">
          {(id, d) => <input id={id} aria-describedby={d} className="input" type="url" maxLength={2048} value={f.webhookUrl} onChange={set("webhookUrl")} placeholder={domain ? `https://${domain}/recievr/webhook` : "https://"} />}
        </Field>
        <Field label="Get paid in">
          {(id) => (
            <select id={id} className="input" value={f.asset} onChange={set("asset")} disabled={!opts}>
              {opts?.settlement.slice().sort((a, b) => a.chainName.localeCompare(b.chainName) || a.symbol.localeCompare(b.symbol)).map((a) => (
                <option key={`${a.chain}:${a.symbol}`} value={`${a.chain}:${a.symbol}`}>
                  {a.symbol} on {a.chainName}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Your wallet address" hint={`${shape.hint} Payouts go here, straight to you. In test mode nothing real is sent.`}>
          {(id, d) => <input id={id} aria-describedby={d} className="input mono" required maxLength={100} spellCheck={false} autoComplete="off" value={f.address} onChange={set("address")} placeholder={shape.holder} />}
        </Field>
        <Problem error={error} />
        <div className="row end">
          <Button kind="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button kind="ink" busy={busy} type="submit">
            Create project
          </Button>
        </div>
        <p className="field-hint">You'll confirm with your passkey.</p>
      </form>
    </Dialog>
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
        <p className="muted">Each change here asks for your passkey first.</p>
      </div>
      <Problem error={error} />
      <Card title="Passkeys" note="Sign in with any of these. Keep at least two, on different devices.">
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
              {me.passkeys.length > 1 ? (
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

      <Card title="Recovery codes" note={`${me.recoveryCodesLeft} of 10 left. With your email, one of these starts a 72-hour recovery if you lose every passkey.`}>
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

function ProjectScreen({ org, project, onBack }: { org: OrgRef; project: Project; onBack: () => void }) {
  const [d, setD] = useState<ProjectDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [apiBase, setApiBase] = useState<string>("");
  const load = useCallback(() => {
    api.project(org.id, project.id).then(setD, (e) => setError(errText(e, "Couldn't load this project.")));
  }, [org.id, project.id]);
  useEffect(() => {
    load();
    api.options().then((o) => setApiBase(o.publicUrl ?? ""), () => {});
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
          {project.paused ? <span className="badge tone-warn">Paused</span> : <span className="badge">Test</span>}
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

          {d.sessions.length === 0 ? (
            <div className="panel empty">
              <h2 className="h2">Take your first test payment</h2>
              <p className="muted">Your server asks Recievr for a checkout with your secret key, then sends the customer to the link it gets back. In test mode nothing real is paid.</p>
              <pre className="code">{`curl ${apiBase || "https://pay.recievr.com"}/v1/sessions \\
  -H "Authorization: Bearer rcsk_test_${project.keyId}_…" \\
  -H "Idempotency-Key: order-1001" \\
  -H "Content-Type: application/json" \\
  -d '{"amount_cents": 4900, "reference": "order-1001"}'`}</pre>
              <p className="muted small">Open the checkout_url from the reply to see what your customer sees.</p>
            </div>
          ) : (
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
        </>
      ) : null}
    </section>
  );
}
