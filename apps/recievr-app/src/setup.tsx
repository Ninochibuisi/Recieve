/**
 * Project setup: a short guided flow to make a project, and a setup guide on
 * the project page that walks from keys to a working webhook to the first
 * test payment. The use case picks the words and the code sample; it changes
 * no rule about money.
 */
import { useEffect, useState } from "react";
import { api, ApiError, cancelled, type NewProject, type Project, type UseCase } from "./api";
import { referral, store } from "./local";
import { live } from "./site";
import { Button, CopyButton, Dialog, Field, Problem } from "./ui";

const errText = (e: unknown, fallback: string) => (cancelled(e) ? null : e instanceof ApiError ? e.message : fallback);

type Case = { title: string; line: string; next: string; reference: string; amount: number; sample: (key: string) => string };

const node = (body: string, key: string) => `import { Recievr } from "@recievr/node";

const recievr = new Recievr({ apiKey: process.env.RECIEVR_API_KEY! }); // rcsk_${live() ? "live" : "test"}_${key}_…

${body}`;

export const CASES: Record<UseCase, Case> = {
  sales: {
    title: "Sell from a link",
    line: "No website needed. Make a page for each thing you sell and share it anywhere.",
    next: "Make a sale page, share its link, and see the payment here.",
    reference: "bag-1",
    amount: 4900,
    sample: () => "",
  },
  store: {
    title: "Online store",
    line: "Customers pay at checkout and the order ships once it's paid.",
    next: "When the customer presses Pay, your server starts a checkout for the order total and sends them to it. Mark the order paid only when the webhook says so.",
    reference: "order-1001",
    amount: 4900,
    sample: (k) => node(`// the total comes from your database, never from the browser
const checkout = await recievr.sessions.create({ amountCents: order.totalCents, reference: order.id });
// send the customer to checkout.checkoutUrl`, k),
  },
  invoices: {
    title: "Invoices for clients",
    line: "Send a client a link for each invoice and see when it's paid.",
    next: "Make a checkout for each invoice and send the client its link. The webhook tells you when the invoice is paid.",
    reference: "inv-2026-014",
    amount: 120000,
    sample: (k) => node(`const checkout = await recievr.sessions.create({ amountCents: invoice.totalCents, reference: invoice.number });
await emailClient(invoice.client, checkout.checkoutUrl);`, k),
  },
  subscriptions: {
    title: "Subscriptions",
    line: "Charge the same amount every month or year.",
    next: "Each billing period, make a checkout for the plan's price and send the customer its link. Renew their plan when the webhook says it's paid.",
    reference: "sub-88-2026-12",
    amount: 1500,
    sample: (k) => node(`// once per billing period
const checkout = await recievr.sessions.create({ amountCents: plan.priceCents, reference: \`\${sub.id}-\${period}\` });
await emailCustomer(sub.customer, checkout.checkoutUrl);`, k),
  },
  donations: {
    title: "Donations",
    line: "Supporters choose an amount and give.",
    next: "Let the supporter pick an amount on your page, check it on your server, then start a checkout for it.",
    reference: "gift-5521",
    amount: 2500,
    sample: (k) => node(`const cents = Math.round(Number(form.amount) * 100);
if (!(cents >= 100 && cents <= 1_000_000)) throw new Error("pick an amount between $1 and $10,000");
const checkout = await recievr.sessions.create({ amountCents: cents, reference: gift.id });`, k),
  },
  platform: {
    title: "Platform or marketplace",
    line: "Take payments for your sellers, then pay them.",
    next: "Take each payment with your own reference for the seller, then pay sellers from Payouts, or from your server with a payout key.",
    reference: "seller-17-order-3",
    amount: 8000,
    sample: (k) => node(`const checkout = await recievr.sessions.create({ amountCents: order.totalCents, reference: \`\${seller.id}-\${order.id}\` });
// later: pay the seller their share from your balance in Payouts`, k),
  },
  custom: {
    title: "Something else",
    line: "Use the API your own way.",
    next: "Your server starts a checkout with your secret key and sends the customer to the link it gets back.",
    reference: "order-1001",
    amount: 4900,
    sample: (k) => node(`const checkout = await recievr.sessions.create({ amountCents: 4900, reference: "order-1001" });`, k),
  },
};
const ORDER: UseCase[] = ["sales", "store", "invoices", "subscriptions", "donations", "platform", "custom"];

type Options = Awaited<ReturnType<typeof api.options>>;
const STEPS = ["What it's for", "About it", "Getting paid", "Your server"] as const;
/** Selling from links needs no server, so nothing asks for one. */
const SELL_STEPS = ["What it's for", "About it", "Getting paid", "Check it"] as const;

/** A new test project in four short steps. */
export function NewProjectFlow({ org, onClose, onMade }: { org: string; onClose: () => void; onMade: (r: Awaited<ReturnType<typeof api.createProject>>) => void }) {
  const [step, setStep] = useState(0);
  const [opts, setOpts] = useState<Options | null>(null);
  const [f, setF] = useState({ useCase: "" as UseCase | "", name: "", domain: "", webhookUrl: "", asset: "", address: "" });
  const isLive = live();
  const sells = f.useCase === "sales";
  const steps = !f.useCase || sells ? SELL_STEPS : STEPS;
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
  const set = (k: "name" | "domain" | "webhookUrl" | "asset" | "address") => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF((x) => ({ ...x, [k]: e.target.value }));
  const domain = f.domain.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  const chain = f.asset.split(":")[0] ?? "";
  const shape = chain === "tron" ? { hint: "A Tron address, starting with T.", holder: "T…", like: /^T[1-9A-HJ-NP-Za-km-z]{33}$/ } : chain === "solana" ? { hint: "A Solana address.", holder: "", like: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/ } : { hint: "Starts with 0x.", holder: "0x…", like: /^0x[0-9a-fA-F]{40}$/ };
  const asset = opts?.settlement.find((a) => `${a.chain}:${a.symbol}` === f.asset);

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const [c = "", symbol = ""] = f.asset.split(":");
      const ref = referral();
      const p: NewProject = {
        name: f.name.trim(),
        ...(sells ? {} : { domain, webhookUrl: f.webhookUrl.trim() || `https://${domain}/recievr/webhook`, allowedOrigins: [`https://${domain}`] }),
        chain: c,
        symbol,
        address: f.address.trim(),
        ...(f.useCase ? { useCase: f.useCase } : {}),
        ...(ref ? { referralCode: ref } : {}),
      };
      const r = await api.createProject(org, p, await api.proof());
      if (ref) store.set("recievr.ref", null);
      onMade(r);
    } catch (err) {
      setError(errText(err, "Couldn't create the project."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog title={isLive ? "New live project" : "New test project"} onClose={onClose}>
      <ol className="wizard-steps" aria-label="Steps">
        {steps.map((s, i) => (
          <li key={s} className={i < step ? "done" : i === step ? "now" : ""} aria-current={i === step ? "step" : undefined}>
            <span className="step-n">{i + 1}</span> {s}
          </li>
        ))}
      </ol>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          // Caught here, not after the code that confirms it's you.
          if (step === 2 && !shape.like.test(f.address.trim())) return setError(`That isn't ${asset ? `a ${asset.chainName} address` : "an address"}. Copy it again from your wallet.`);
          if (step < steps.length - 1) setStep(step + 1);
          else void create();
        }}
      >
        {step === 0 ? (
          <fieldset className="cases">
            <legend className="muted">What will you use it for?</legend>
            {ORDER.map((k) => (
              <label key={k} className={`case ${f.useCase === k ? "on" : ""}`}>
                <input type="radio" name="useCase" value={k} checked={f.useCase === k} onChange={() => setF((x) => ({ ...x, useCase: k }))} />
                <span className="strong">{CASES[k].title}</span>
                <span className="muted small">{CASES[k].line}</span>
              </label>
            ))}
          </fieldset>
        ) : null}
        {step === 1 ? (
          <>
            <Field label={sells ? "Your shop's name" : "Name"} hint={sells ? "What buyers see. Use the name they know you by." : undefined}>{(id) => <input id={id} className="input" required maxLength={80} value={f.name} onChange={set("name")} placeholder="Northwind Audio" autoFocus />}</Field>
            {sells ? null : (
              <Field label="Website" hint="Shown at checkout. Only this site can open it.">
                {(id, d) => <input id={id} aria-describedby={d} className="input" required maxLength={253} value={f.domain} onChange={set("domain")} placeholder="northwind.example" inputMode="url" />}
              </Field>
            )}
          </>
        ) : null}
        {step === 2 ? (
          <>
            <p className="muted">Customers pay in any supported coin. You receive this one, straight to your wallet.</p>
            <Field label="Get paid in">
              {(id) => (
                <select id={id} className="input" value={f.asset} onChange={set("asset")} disabled={!opts}>
                  {opts?.settlement
                    .slice()
                    .sort((a, b) => a.chainName.localeCompare(b.chainName) || a.symbol.localeCompare(b.symbol))
                    .map((a) => (
                      <option key={`${a.chain}:${a.symbol}`} value={`${a.chain}:${a.symbol}`}>
                        {a.symbol} on {a.chainName}
                      </option>
                    ))}
                </select>
              )}
            </Field>
            <Field label="Your wallet address" hint={`${shape.hint} Your money goes straight here.${isLive ? ` Check it twice: money sent to a wrong address can't be brought back.${asset ? ` If it's an exchange address, make sure the exchange takes ${asset.symbol} on ${asset.chainName}.` : ""}` : " In test mode nothing real is sent."}`}>
              {(id, d) => <input id={id} aria-describedby={d} className="input mono" required maxLength={100} spellCheck={false} autoComplete="off" value={f.address} onChange={set("address")} placeholder={shape.holder} autoFocus />}
            </Field>
            <details className="small">
              <summary>Where do I find this?</summary>
              <p className="muted">
                In a wallet app or an exchange account, choose Receive or Deposit, then {asset ? `${asset.symbol} on ${asset.chainName}` : "this coin and network"}, and copy the address. No account yet? Open one with a wallet or exchange you trust that takes {asset ? `${asset.symbol} on ${asset.chainName}` : "it"}.
              </p>
              <p className="muted">An exchange address is also more private: many people's money passes through it, so nobody can add up your sales.</p>
            </details>
          </>
        ) : null}
        {step === 3 ? (
          <>
            {sells ? null : (
              <Field label="Webhook address" hint="Where we tell your server a payment is done. You can add it later.">
                {(id, d) => <input id={id} aria-describedby={d} className="input" type="url" maxLength={2048} value={f.webhookUrl} onChange={set("webhookUrl")} placeholder={domain ? `https://${domain}/recievr/webhook` : "https://"} autoFocus />}
              </Field>
            )}
            <dl className="facts review">
              <div>
                <dt>Project</dt>
                <dd>
                  {f.name.trim()} · {sells ? "" : `${domain} · `}{f.useCase ? CASES[f.useCase].title : CASES.custom.title}
                </dd>
              </div>
              <div>
                <dt>Paid in</dt>
                <dd>{asset ? `${asset.symbol} on ${asset.chainName}` : ""}</dd>
              </div>
              <div>
                <dt>To</dt>
                <dd className="mono break">{f.address.trim()}</dd>
              </div>
            </dl>
          </>
        ) : null}
        <Problem error={error} />
        <div className="row between">
          {step > 0 ? (
            <Button kind="ghost" onClick={() => setStep(step - 1)}>
              Back
            </Button>
          ) : (
            <Button kind="ghost" onClick={onClose}>
              Cancel
            </Button>
          )}
          <Button kind="ink" busy={busy} type="submit" disabled={step === 0 && !f.useCase}>
            {step < steps.length - 1 ? "Continue" : "Create project"}
          </Button>
        </div>
        {step === steps.length - 1 ? <p className="field-hint">You'll confirm it's you.{sells ? "" : " Your keys are shown once, next."}</p> : null}
      </form>
    </Dialog>
  );
}

/** The project page's setup guide: three checks, from keys to a first test payment. */
export function SetupGuide({ org, project, paidCount, canDevelop, canKeys, apiBase, onProject }: { org: string; project: Project; paidCount: number; canDevelop: boolean; canKeys: boolean; apiBase: string; onProject: (p: Project) => void }) {
  const useCase: UseCase = project.useCase ?? "custom";
  const c = CASES[useCase];
  const [test, setTest] = useState<{ delivered: boolean; problem: string | null; ms: number } | null>(null);
  const [busy, setBusy] = useState<"" | "test" | "hook" | "case">("");
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [hook, setHook] = useState(project.webhookUrl);
  const hookOk = test ? test.delivered : !!project.webhookCheckedAt;
  const done = [true, hookOk, paidCount > 0];
  const left = done.filter((d) => !d).length;

  const sendTest = async () => {
    setBusy("test");
    setError(null);
    try {
      setTest(await api.testWebhook(org, project.id));
    } catch (e) {
      setError(errText(e, "Couldn't send the test."));
    } finally {
      setBusy("");
    }
  };

  // No website and no server: the only thing left is something to sell.
  if (useCase === "sales" && !project.webhookUrl)
    return (
      <div className="panel stack-sm setup">
        <h2 className="h2">{paidCount ? "Set up and working" : "Make your first sale page"}</h2>
        <p className="muted">Add photos and a price, then share the link in a chat, on social media or as a printed code.{live() ? "" : " Everything here is test mode: no real money moves."}</p>
        <div className="row">
          <a className="btn btn-ink" href={`#/projects/${project.id}/links?new`}>
            Make a sale page
          </a>
          <a className="btn btn-soft" href={`#/projects/${project.id}/settings`}>
            Add your logo
          </a>
        </div>
      </div>
    );
  return (
    <div className="panel setup">
      <div className="row between">
        <div>
          <h2 className="h2">{left === 0 ? "Set up and working" : "Finish setting up"}</h2>
          <p className="muted small">{left === 0 ? `Keys, webhook and a ${live() ? "first" : "test"} payment all work.` : `${left} of 3 left.${live() ? " This project takes real payments." : " Everything here is test mode: no real money moves."}`}</p>
        </div>
        {canDevelop ? (
          <label className="row small">
            <span className="muted">Building</span>
            <select
              className="input input-sm"
              value={useCase}
              disabled={busy === "case"}
              onChange={async (e) => {
                setBusy("case");
                setError(null);
                try {
                  onProject((await api.setUseCase(org, project.id, e.target.value as UseCase)).project);
                } catch (err) {
                  setError(errText(err, "Couldn't change it."));
                } finally {
                  setBusy("");
                }
              }}
            >
              {ORDER.map((k) => (
                <option key={k} value={k}>
                  {CASES[k].title}
                </option>
              ))}
            </select>
          </label>
        ) : null}
      </div>
      <ol className="checks">
        <li className={done[0] ? "done" : ""}>
          <span className="check-mark" aria-hidden>
            {done[0] ? "✓" : "1"}
          </span>
          <div className="grow stack-sm">
            <p className="strong">Keys</p>
            <p className="muted small">
              Your secret key starts <span className="mono">rcsk_{live() ? "live" : "test"}_{project.keyId}</span>. Keep it on your server. Lost it? Make a new one under Developers.
            </p>
          </div>
        </li>
        <li className={done[1] ? "done" : ""}>
          <span className="check-mark" aria-hidden>
            {done[1] ? "✓" : "2"}
          </span>
          <div className="grow stack-sm">
            <p className="strong">Webhook</p>
            {editing ? (
              <form
                className="row wrap"
                onSubmit={async (e) => {
                  e.preventDefault();
                  setBusy("hook");
                  setError(null);
                  try {
                    const r = await api.setWebhook(org, project.id, hook.trim(), await api.proof());
                    onProject(r.project);
                    setEditing(false);
                    setTest(null);
                  } catch (err) {
                    setError(errText(err, "Couldn't change the webhook address."));
                  } finally {
                    setBusy("");
                  }
                }}
              >
                <input className="input input-sm grow" type="url" required maxLength={2048} value={hook} onChange={(e) => setHook(e.target.value)} aria-label="Webhook address" autoFocus />
                <Button kind="ink" className="btn-sm" type="submit" busy={busy === "hook"}>
                  Save
                </Button>
                <Button kind="ghost" className="btn-sm" onClick={() => (setEditing(false), setHook(project.webhookUrl))}>
                  Cancel
                </Button>
              </form>
            ) : (
              <p className="muted small">
                {project.webhookUrl ? <>Updates go to <span className="mono break">{project.webhookUrl}</span></> : "No address yet. Add one if you have a server that should hear about payments."}
              </p>
            )}
            {test ? (
              <div className={`notice ${test.delivered ? "tone-ok" : "tone-warn"}`} role="status">
                {test.delivered ? `Your server took the test event in ${test.ms} ms.` : test.problem}
              </div>
            ) : (
              <p className="muted small">Send a signed test event to check your server reads it. It carries no payment.</p>
            )}
            {!editing ? (
              <div className="row wrap">
                {canDevelop ? (
                  <Button kind={hookOk ? "soft" : "ink"} className="btn-sm" busy={busy === "test"} onClick={sendTest}>
                    Send test event
                  </Button>
                ) : null}
                {canKeys ? (
                  <Button kind="ghost" className="btn-sm" onClick={() => setEditing(true)}>
                    Change address
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
        </li>
        <li className={done[2] ? "done" : ""}>
          <span className="check-mark" aria-hidden>
            {done[2] ? "✓" : "3"}
          </span>
          <div className="grow stack-sm">
            <p className="strong">{live() ? "First live payment" : "First test payment"}</p>
            <p className="muted small">{c.next}</p>
            {!done[2] ? (
              <>
                <Sample label="With the server library" code={c.sample(project.keyId)} />
                <Sample
                  label="Or straight from a terminal"
                  code={`curl ${apiBase || "https://pay.recievr.com"}/v1/sessions \\
  -H "Authorization: Bearer rcsk_${live() ? "live" : "test"}_${project.keyId}_…" \\
  -H "Idempotency-Key: ${c.reference}" \\
  -H "Content-Type: application/json" \\
  -d '{"amount_cents": ${c.amount}, "reference": "${c.reference}"}'`}
                />
                <p className="muted small">{live() ? "Open the checkout link from the reply to see what your customer sees. This one takes real money." : "Open the checkout link from the reply to see what your customer sees, and finish it with a test payment."}</p>
              </>
            ) : (
              <p className="muted small">
                {paidCount} {live() ? "" : "test "}payment{paidCount === 1 ? "" : "s"} done.
              </p>
            )}
          </div>
        </li>
      </ol>
      <Problem error={error} />
    </div>
  );
}

function Sample({ label, code }: { label: string; code: string }) {
  return (
    <div className="sample">
      <div className="row between">
        <span className="label">{label}</span>
        <CopyButton value={code} />
      </div>
      <pre className="code">{code}</pre>
    </div>
  );
}
