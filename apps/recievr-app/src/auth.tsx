/**
 * Sign-in your way: password, emailed code or link, authenticator app or
 * passkey. Extra protection is recommended, never forced.
 */
import qrcode from "qrcode-generator";
import { useEffect, useMemo, useState } from "react";
import { api, ApiError, cancelled, whenCodeNeeded, type Me, type SignInStep } from "./api";
import { Button, CopyButton, Dialog, Field, Problem } from "./ui";

const message = (e: unknown, fallback: string) => (cancelled(e) ? null : e instanceof ApiError ? e.message : fallback);

/* ---------- confirming a change without a passkey ---------- */

type Ask = { methods: ("authenticator" | "email")[]; resolve: (proof: string) => void; reject: (e: Error) => void };

/** Mounted once. Opens when a change needs confirming and there's no passkey to touch. */
export function ConfirmHost() {
  const [ask, setAsk] = useState<Ask | null>(null);
  const [method, setMethod] = useState<"authenticator" | "email">("email");
  const [sent, setSent] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    whenCodeNeeded(
      (methods) =>
        new Promise<string>((resolve, reject) => {
          setAsk({ methods, resolve, reject });
          setMethod(methods.includes("authenticator") ? "authenticator" : "email");
          setSent(null);
          setCode("");
          setError(null);
        }),
    );
  }, []);
  useEffect(() => {
    if (ask && method === "email" && !sent) {
      api.stepUpEmail().then((r) => setSent(r.sent), (e) => setError(message(e, "Couldn't send the code.")));
    }
  }, [ask, method, sent]);

  if (!ask) return null;
  const close = () => {
    ask.reject(Object.assign(new Error("cancelled"), { name: "AbortError" }));
    setAsk(null);
  };
  return (
    <Dialog title="Confirm it's you" onClose={close}>
      <form
        className="stack"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            const r = await api.stepUpCode(method, code.replace(/\s/g, ""));
            ask.resolve(r.proof);
            setAsk(null);
          } catch (err) {
            setError(message(err, "Couldn't check the code."));
          } finally {
            setBusy(false);
          }
        }}
      >
        <p className="muted">{method === "authenticator" ? "Enter the 6-digit code from your authenticator app." : (sent ?? "Sending a code to your email.")}</p>
        <Field label="Code">{(id) => <input id={id} className="input code-input num" inputMode="numeric" autoComplete="one-time-code" maxLength={7} required value={code} onChange={(e) => setCode(e.target.value)} placeholder="000000" autoFocus />}</Field>
        <Problem error={error} />
        <Button kind="light" busy={busy} type="submit">
          Confirm
        </Button>
        {ask.methods.length > 1 ? (
          <button type="button" className="linkish" onClick={() => (setMethod(method === "email" ? "authenticator" : "email"), setCode(""), setError(null))}>
            {method === "email" ? "Use my authenticator app instead" : "Email me a code instead"}
          </button>
        ) : null}
      </form>
    </Dialog>
  );
}

/* ---------- the second step of a sign-in ---------- */

/** Asks for the emailed code or the authenticator code until the server says the sign-in is done. */
export function SignInSecondStep({ first, email, onIn, onBack }: { first: SignInStep; email: string; onIn: () => void; onBack: () => void }) {
  const [step, setStep] = useState(first);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const auth = step.next === "authenticator";
  return (
    <form
      className="stack"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try {
          const r = await api.signInCode(step.flow, code.trim());
          if ("done" in r) onIn();
          else (setStep(r), setCode(""));
        } catch (err) {
          setError(message(err, "Couldn't check the code."));
        } finally {
          setBusy(false);
        }
      }}
    >
      <p className="muted">
        {auth ? (
          "Enter the 6-digit code from your authenticator app. Lost your phone? A recovery code works here too."
        ) : (
          <>
            {step.sent ?? <>We emailed a code and a sign-in link to <strong>{email}</strong>.</>} Enter the code here, or tap the link in the email.
          </>
        )}
      </p>
      <Field label={auth ? "Authenticator code" : "Code from the email"}>
        {(id) => <input id={id} className="input code-input num" inputMode={auth ? "text" : "numeric"} autoComplete="one-time-code" maxLength={24} required value={code} onChange={(e) => setCode(e.target.value)} placeholder="000000" autoFocus />}
      </Field>
      <Problem error={error} />
      <Button kind="light" busy={busy} type="submit">
        Sign in
      </Button>
      <p className="aside-line">
        <button type="button" className="linkish" onClick={onBack}>
          Start again
        </button>
      </p>
    </form>
  );
}

/** Finishes a sign-in from the link in the email (#link=...), then asks for an authenticator code if needed. */
export function useEmailLink(): { state: "none" | "checking" | "error"; error: string | null; step: SignInStep | null; done: boolean } {
  const link = useMemo(() => new URLSearchParams(location.hash.slice(1)).get("link"), []);
  const [s, setS] = useState<{ state: "none" | "checking" | "error"; error: string | null; step: SignInStep | null; done: boolean }>({ state: link ? "checking" : "none", error: null, step: null, done: false });
  useEffect(() => {
    if (!link) return;
    history.replaceState(null, "", location.pathname); // the link works once; keep it out of history
    api.signInLink(link).then(
      (r) => setS("done" in r ? { state: "none", error: null, step: null, done: true } : { state: "none", error: null, step: r, done: false }),
      (e) => setS({ state: "error", error: message(e, "That link didn't work. Sign in again."), step: null, done: false }),
    );
  }, [link]);
  return s;
}

/* ---------- forgotten password ---------- */

export function ResetPassword({ email: start, onDone }: { email: string; onDone: () => void }) {
  const [email, setEmail] = useState(start);
  const [sent, setSent] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [authCode, setAuthCode] = useState("");
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<void>, fallback: string) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(message(e, fallback));
    } finally {
      setBusy(false);
    }
  };
  if (done)
    return (
      <div className="stack">
        <div className="notice tone-ok" role="status">
          Your password is changed and every device was signed out. As a precaution, keys, payout addresses and payouts stay paused until {new Date(done).toLocaleString()}.
        </div>
        <Button kind="light" onClick={onDone}>
          Sign in
        </Button>
      </div>
    );
  if (!sent)
    return (
      <form className="stack" onSubmit={(e) => (e.preventDefault(), void run(async () => setSent((await api.resetCode(email.trim())).sent), "Couldn't send the code."))}>
        <Field label="Email">{(id) => <input id={id} className="input" type="email" autoComplete="email" required maxLength={254} value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />}</Field>
        <Problem error={error} />
        <Button kind="light" busy={busy} type="submit">
          Email me a reset code
        </Button>
      </form>
    );
  return (
    <form className="stack" onSubmit={(e) => (e.preventDefault(), void run(async () => setDone((await api.reset(email.trim(), code.trim(), password, authCode.trim())).lockedUntil), "Couldn't reset the password."))}>
      <p className="muted">{sent}</p>
      <Field label="Code from the email">{(id) => <input id={id} className="input code-input num" inputMode="numeric" autoComplete="one-time-code" maxLength={7} required value={code} onChange={(e) => setCode(e.target.value)} placeholder="000000" autoFocus />}</Field>
      <Field label="New password" hint="At least 10 characters. A few unrelated words together work well.">
        {(id, d) => <input id={id} aria-describedby={d} className="input" type="password" autoComplete="new-password" required minLength={10} maxLength={128} value={password} onChange={(e) => setPassword(e.target.value)} />}
      </Field>
      <Field label="Authenticator code" hint="Only if you added an authenticator app.">
        {(id, d) => <input id={id} aria-describedby={d} className="input num" inputMode="numeric" autoComplete="one-time-code" maxLength={7} value={authCode} onChange={(e) => setAuthCode(e.target.value)} placeholder="000000" />}
      </Field>
      <Problem error={error} />
      <Button kind="light" busy={busy} type="submit">
        Set new password
      </Button>
    </form>
  );
}

/* ---------- Security page: password and authenticator ---------- */

function Qr({ text }: { text: string }) {
  const { d, n } = useMemo(() => {
    const qr = qrcode(0, "M");
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    let d = "";
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
    return { d, n };
  }, [text]);
  return (
    <svg className="qr" width="180" height="180" viewBox={`-2 -2 ${n + 4} ${n + 4}`} role="img" aria-label="Code to scan with your authenticator app" shapeRendering="crispEdges">
      <rect x="-2" y="-2" width={n + 4} height={n + 4} fill="#fff" />
      <path d={d} fill="#111" />
    </svg>
  );
}

export function PasswordCard({ me, refresh, Card }: { me: Me; refresh: () => void; Card: (p: { title: string; note: string; children: React.ReactNode }) => React.ReactElement }) {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const save = async (next: string | null) => {
    setBusy(true);
    setError(null);
    try {
      await api.setPassword(next, await api.proof());
      setOk(next === null ? "Password removed. You'll sign in with a passkey or an emailed link." : "Password saved. Other devices were signed out.");
      setOpen(false);
      setPassword("");
      refresh();
    } catch (e) {
      setError(message(e, "Couldn't save it."));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title="Password" note={me.password ? "You sign in with your password, then a code from your email or authenticator app." : "No password yet. Add one if you'd rather sign in with a password."}>
      {ok ? (
        <div className="notice tone-ok" role="status">
          {ok}
        </div>
      ) : null}
      <Problem error={error} />
      {open ? (
        <form className="stack" onSubmit={(e) => (e.preventDefault(), void save(password))}>
          <Field label={me.password ? "New password" : "Password"} hint="At least 10 characters. A few unrelated words together work well.">
            {(id, d) => <input id={id} aria-describedby={d} className="input" type="password" autoComplete="new-password" required minLength={10} maxLength={128} value={password} onChange={(e) => setPassword(e.target.value)} autoFocus />}
          </Field>
          <div className="row wrap">
            <Button kind="ink" busy={busy} type="submit">
              Save password
            </Button>
            <Button kind="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <div className="row wrap">
          <Button kind="ink" onClick={() => setOpen(true)}>
            {me.password ? "Change password" : "Add a password"}
          </Button>
          {me.password && me.passkeys.length ? (
            <Button kind="ghost" busy={busy} onClick={() => confirm("Remove your password? You'll sign in with your passkey.") && void save(null)}>
              Remove password
            </Button>
          ) : null}
        </div>
      )}
    </Card>
  );
}

export function AuthenticatorCard({ me, refresh, Card }: { me: Me; refresh: () => void; Card: (p: { title: string; note: string; children: React.ReactNode }) => React.ReactElement }) {
  const [setup, setSetup] = useState<{ secret: string; otpauth: string } | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<void>, fallback: string) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(message(e, fallback));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title="Authenticator app" note={me.authenticator ? "On. Signing in asks for a code from your app, like Google Authenticator, 1Password or Authy." : "Recommended. A code from an app on your phone, like Google Authenticator, keeps your account safe even if someone learns your password."}>
      <Problem error={error} />
      {setup ? (
        <form className="stack" onSubmit={(e) => (e.preventDefault(), void run(async () => (await api.totpFinish(code.trim()), setSetup(null), setCode(""), refresh()), "Couldn't check the code."))}>
          <p className="muted small">Scan this with your authenticator app, then enter the 6-digit code it shows.</p>
          <Qr text={setup.otpauth} />
          <div className="secret">
            <div className="row between">
              <span className="label">Or type this key</span>
              <CopyButton value={setup.secret} />
            </div>
            <code className="secret-v mono">{setup.secret}</code>
          </div>
          <Field label="Code from the app">{(id) => <input id={id} className="input code-input num" inputMode="numeric" autoComplete="one-time-code" maxLength={7} required value={code} onChange={(e) => setCode(e.target.value)} placeholder="000000" />}</Field>
          <div className="row wrap">
            <Button kind="ink" busy={busy} type="submit">
              Turn on
            </Button>
            <Button kind="ghost" onClick={() => setSetup(null)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : me.authenticator ? (
        <Button kind="ghost" busy={busy} onClick={() => confirm("Turn off the authenticator app?") && void run(async () => (await api.totpRemove(await api.proof()), refresh()), "Couldn't turn it off.")}>
          Turn off
        </Button>
      ) : (
        <Button kind="ink" busy={busy} onClick={() => void run(async () => setSetup(await api.totpStart(await api.proof())), "Couldn't start the setup.")}>
          Set up an authenticator app
        </Button>
      )}
    </Card>
  );
}
