/** Who can get in: the team, and this person's own sign-in. */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api, type AlertPrefs, type Me, type Member, type OrgRef, type Role } from "./api";
import { AuthenticatorCard, PasswordCard } from "./auth";
import { Button, CodeSheet, Field, Problem, when } from "./ui";
import { errText, may, ROLE_HELP, ROLE_WORDS } from "./words";

export function Team({ org, me }: { org: OrgRef; me: Me }) {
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
  const roles: Role[] = org.role === "owner" ? ["owner", "admin", "developer", "finance", "viewer", "cashier"] : ["admin", "developer", "finance", "viewer", "cashier"];
  return (
    <section className="stack">
      <div>
        <h1 className="h1">Team</h1>
        <p className="muted">Large payouts need two people.</p>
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
                  {(m.role === "owner" || org.role === "owner" ? (["owner", "admin", "developer", "finance", "viewer", "cashier"] as Role[]) : roles).map((r) => (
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

const ALERT_LINES: { id: keyof AlertPrefs; label: string; note: string }[] = [
  { id: "paid", label: "Each payment", note: "An email when an order is paid in full." },
  { id: "attention", label: "Payments that need a look", note: "Short, held, paid twice, reported or failed." },
  { id: "webhooks", label: "My server stopped taking updates", note: "At most one an hour for each project." },
];

/** Which emails this person gets about the business. Their own choice; nobody else's changes. */
function AlertsCard({ org }: { org: OrgRef }) {
  const [prefs, setPrefs] = useState<AlertPrefs | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => void api.alerts(org.id).then((r) => setPrefs(r.alerts), (e) => setError(errText(e, "Couldn't load your email alerts."))), [org.id]);
  const flip = async (id: keyof AlertPrefs) => {
    if (!prefs) return;
    const next = { ...prefs, [id]: !prefs[id] };
    setPrefs(next);
    setSaved(false);
    setError(null);
    try {
      setPrefs((await api.setAlerts(org.id, next)).alerts);
      setSaved(true);
    } catch (e) {
      setPrefs(prefs);
      setError(errText(e, "Couldn't save."));
    }
  };
  return (
    <div className="panel stack">
      <div>
        <h2 className="h2">Email alerts</h2>
        <p className="muted small">Sent to {org.name ? `you about ${org.name}` : "you"}. Live payments only.</p>
      </div>
      {prefs ? (
        <div className="stack-sm">
          {ALERT_LINES.map((l) => (
            <label key={l.id} className="check">
              <input type="checkbox" checked={prefs[l.id]} onChange={() => void flip(l.id)} />
              <span className="event-label">
                {l.label}
                <span className="muted small">{l.note}</span>
              </span>
            </label>
          ))}
        </div>
      ) : null}
      {saved ? (
        <p className="muted small" role="status">
          Saved
        </p>
      ) : null}
      <Problem error={error} />
    </div>
  );
}

export function Security({ me, org, refresh, onOut }: { me: Me; org: OrgRef | null; refresh: () => void; onOut: () => void }) {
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
      {org ? <AlertsCard org={org} /> : null}
      <PasswordCard me={me} refresh={refresh} Card={Card} />
      <AuthenticatorCard me={me} refresh={refresh} Card={Card} />
      <Card title="Passkeys" note={me.passkeys.length ? "Keep at least two, on different devices." : "Sign in with your face, fingerprint or PIN."}>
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

      <Card title="Recovery codes" note={`${me.recoveryCodesLeft} of 10 left.`}>
        {codes ? <CodeSheet codes={codes} /> : null}
        <Button kind="soft" busy={busy === "codes"} onClick={() => confirm("Make new recovery codes? The old ones stop working.") && void run("codes", async () => (setCodes((await api.newRecoveryCodes(await api.proof())).codes), refresh()), "Couldn't make new codes.")}>
          Make new codes
        </Button>
      </Card>

      <Card title="Recovery contact" note="Gets told about any recovery, and can stop it.">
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

      <Card title="Sessions" note="Ends every session, this one too.">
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
