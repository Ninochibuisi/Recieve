import { useState } from "react";
import { api, ApiError } from "../api";
import { ago, Button, CopyButton, Dialog, Field, Icon, useLoad, useStepUp, useToast, when } from "../ui";

/** Your sign-in: passkeys, the recovery address, recovery codes. */
export function Security() {
  const { data, error, reload } = useLoad(() => api.security());
  const stepUp = useStepUp();
  const toast = useToast();
  const [addOpen, setAddOpen] = useState(false);
  const [emailOpen, setEmailOpen] = useState(false);
  const [codes, setCodes] = useState<string[] | null>(null);
  if (error) return <div className="notice tone-bad">{error}</div>;
  if (!data) return <div className="loading" aria-busy="true" />;
  return (
    <div className="page narrow">
      <header className="page-head">
        <div>
          <p className="eyebrow">Your sign-in</p>
          <h1 className="h1">Security</h1>
          <p className="muted">
            Signed in as <span className="strong">{data.email}</span>. Only passkeys open this dashboard.
          </p>
        </div>
      </header>

      {!data.alerts ? (
        <div className="notice tone-warn">Sign-in alerts by email are off on this server. Every sign-in and change is still in Activity.</div>
      ) : null}

      <section className="panel">
        <div className="panel-head">
          <h2 className="h2">Passkeys</h2>
          <Button kind="black" className="btn-sm" onClick={() => setAddOpen(true)}>
            Add passkey
          </Button>
        </div>
        <ul className="key-list">
          {data.passkeys.map((p) => (
            <li key={p.id}>
              <span className="key-ico">{Icon.device}</span>
              <span className="grow">
                <span className="strong block">{p.name}</span>
                <span className="muted small">
                  Added {when(p.createdAt)} · last used {ago(p.lastUsedAt)}
                  {p.synced ? " · synced to your account" : ""}
                </span>
              </span>
              {p.approver ? <CopyButton value={JSON.stringify(p.approver, null, 2)} label="Copy approver entry" /> : null}
              <Button
                kind="ghost"
                className="btn-sm"
                disabled={data.passkeys.length <= 1}
                title={data.passkeys.length <= 1 ? "Add another passkey before removing your last one" : undefined}
                onClick={() =>
                  stepUp({
                    title: `Remove "${p.name}"?`,
                    detail: "It stops working at once, and anyone signed in with it is signed out.",
                    confirm: "Remove",
                    danger: true,
                    run: async (proof) => {
                      await api.removePasskey(p.id, proof);
                      toast("Passkey removed.");
                      await reload();
                    },
                  })
                }
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
        <p className="field-hint gap-top">To let a passkey approve held payouts, copy its approver entry into the payout signer's settings. The signer checks every approval against that key itself.</p>
        <p className="field-hint">Keep at least two: one on your phone and one on a laptop or security key, so losing a device never locks you out.</p>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2 className="h2">Recovery address</h2>
          <Button className="btn-sm" onClick={() => setEmailOpen(true)}>
            {data.recoveryEmail ? "Change" : "Add"}
          </Button>
        </div>
        <p className="muted">
          {data.recoveryEmail ? (
            <>
              Alerts also go to <span className="strong">{data.recoveryEmail}</span>.
            </>
          ) : (
            "No recovery address yet. Add a second inbox so you still hear about sign-ins if your main one is lost."
          )}
        </p>
        <p className="field-hint gap-top">Changing it needs a passkey or a code from your authenticator app, and the old address is told.</p>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2 className="h2">Recovery codes</h2>
          <Button
            className="btn-sm"
            onClick={() =>
              stepUp({
                title: "Make new recovery codes?",
                detail: "Your current codes stop working.",
                confirm: "Make new codes",
                run: async (proof) => setCodes((await api.newRecoveryCodes(proof)).codes),
              })
            }
          >
            Make new codes
          </Button>
        </div>
        <p className="muted">
          <span className="strong num">{data.recoveryCodesLeft}</span> of 10 left. With your authenticator app, one of these lets you add a new passkey if you lose every device.
        </p>
      </section>

      {data.otherOwners.length ? (
        <section className="panel">
          <h2 className="h2">Other owner</h2>
          <p className="muted gap-top">{data.otherOwners.join(", ")} can also sign in. Owners are added and removed on the server only.</p>
        </section>
      ) : null}

      {addOpen ? (
        <AddPasskey
          onClose={() => setAddOpen(false)}
          onDone={async () => {
            setAddOpen(false);
            toast("Passkey added.");
            await reload();
          }}
        />
      ) : null}
      {emailOpen ? (
        <RecoveryEmail
          current={data.recoveryEmail}
          onClose={() => setEmailOpen(false)}
          onDone={async () => {
            setEmailOpen(false);
            toast("Recovery address saved.");
            await reload();
          }}
        />
      ) : null}
      {codes ? (
        <Dialog title="Your new recovery codes" wide>
          <div className="stack">
            <div className="notice tone-warn">Shown once. Print them or keep them in a password manager, away from your devices. Each works once.</div>
            <ul className="codes">
              {codes.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
            <div className="row end">
              <Button kind="black" onClick={() => (setCodes(null), void reload())}>
                I've saved them
              </Button>
            </div>
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}

function AddPasskey({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog title="Add a passkey" onClose={busy ? undefined : onClose}>
      <form
        className="stack"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            // first a passkey you already have, then the new one
            await api.addPasskey(name, await api.stepUp());
            onDone();
          } catch (err) {
            setError(err instanceof ApiError ? err.message : "That passkey couldn't be saved.");
            setBusy(false);
          }
        }}
      >
        <p className="dialog-body">You'll confirm with a passkey you already have, then this device or a security key creates the new one.</p>
        <Field label="Name" hint="For example: Work laptop, YubiKey, iPhone." error={error}>
          {(id, d) => <input id={id} aria-describedby={d} className="input" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} required autoFocus />}
        </Field>
        <div className="row end">
          <Button type="button" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button kind="black" busy={busy} disabled={!name.trim()}>
            Create passkey
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function RecoveryEmail({ current, onClose, onDone }: { current: string | null; onClose: () => void; onDone: () => void }) {
  const [email, setEmail] = useState(current ?? "");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (by: { proof: string } | { code: string }) => {
    setBusy(true);
    setError(null);
    try {
      await api.setRecoveryEmail(email.trim() || null, by);
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't save that.");
      setCode("");
      setBusy(false);
    }
  };
  return (
    <Dialog title="Recovery address" onClose={busy ? undefined : onClose}>
      <div className="stack">
        <Field label="Email" hint="Leave empty to remove it.">
          {(id, d) => <input id={id} aria-describedby={d} className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />}
        </Field>
        {error ? (
          <p className="field-error" role="alert">
            {error}
          </p>
        ) : null}
        <Button
          kind="black"
          className="btn-block"
          busy={busy}
          onClick={async () => {
            try {
              setBusy(true);
              await save({ proof: await api.stepUp() });
            } catch (err) {
              setError(err instanceof ApiError ? err.message : "Couldn't save that.");
              setBusy(false);
            }
          }}
        >
          Confirm with passkey
        </Button>
        <p className="or">or with your authenticator app</p>
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            void save({ code });
          }}
        >
          <input aria-label="Code from your authenticator app" className="input code-input grow" style={{ height: 48, fontSize: 18 }} inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} />
          <Button busy={busy} disabled={code.length !== 6}>
            Save with code
          </Button>
        </form>
      </div>
    </Dialog>
  );
}
