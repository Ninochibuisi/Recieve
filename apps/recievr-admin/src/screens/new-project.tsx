import { useMemo, useState } from "react";
import { api, type NewProject as Input } from "../api";
import { go } from "../App";
import { Address, Button, Field, SecretReveal, useLoad, useStepUp, useToast } from "../ui";

type Draft = { name: string; domain: string; webhookUrl: string; origins: string; asset: string; address: string; xpub: string; single: boolean };

const isHttps = (u: string) => {
  try {
    const x = new URL(u);
    return x.protocol === "https:" || (x.protocol === "http:" && (x.hostname === "localhost" || x.hostname === "127.0.0.1"));
  } catch {
    return false;
  }
};

function check(d: Draft) {
  const e: Partial<Record<keyof Draft, string>> = {};
  if (!d.name.trim()) e.name = "Give it a name you'll recognise.";
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d.domain.trim())) e.domain = "Just the domain, like shop.example.com.";
  if (!isHttps(d.webhookUrl.trim())) e.webhookUrl = "An https address on the project's server.";
  const origins = d.origins.split(/[\s,]+/).filter(Boolean);
  if (origins.length === 0 || origins.some((o) => !isHttps(o) || new URL(o).origin !== o.replace(/\/$/, ""))) e.origins = "Full https origins, like https://shop.example.com, one per line.";
  if (!d.asset) e.asset = "Choose what you want to receive.";
  if (!/^0x[0-9a-fA-F]{40}$/.test(d.address.trim()) && !/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(d.address.trim())) e.address = "That doesn't look like a wallet address for this network.";
  if (!d.single && !d.xpub.trim()) e.xpub = "Add your wallet's extended public key, or choose one address for every payment below.";
  else if (!d.single && !/^xpub[1-9A-HJ-NP-Za-km-z]{100,115}$/.test(d.xpub.trim())) e.xpub = "An extended public key starts with xpub. Never paste a private key.";
  return e;
}

export function NewProject() {
  const opts = useLoad(() => api.options());
  const stepUp = useStepUp();
  const toast = useToast();
  const [d, setD] = useState<Draft>({ name: "", domain: "", webhookUrl: "", origins: "", asset: "arbitrum:USDC", address: "", xpub: "", single: false });
  const [step, setStep] = useState<"form" | "review">("form");
  const [tried, setTried] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [created, setCreated] = useState<{ id: string; apiKey: string; webhookSecret: string } | null>(null);
  const errors = useMemo(() => check(d), [d]);
  const show = (k: keyof Draft) => (tried ? (errors[k] ?? null) : null);
  const set = (k: keyof Draft) => (e: { target: { value: string } }) => setD({ ...d, [k]: e.target.value });
  const [chain, symbol] = d.asset.split(":") as [string, string];
  const chainName = opts.data?.settlement.find((s) => s.chain === chain)?.chainName ?? chain;

  const input: Input = {
    name: d.name.trim(),
    domain: d.domain.trim(),
    webhookUrl: d.webhookUrl.trim(),
    allowedOrigins: d.origins.split(/[\s,]+/).filter(Boolean).map((o) => o.replace(/\/$/, "")),
    chain,
    symbol,
    address: d.address.trim(),
    ...(d.single ? { singleAddress: true } : { settlementXpub: d.xpub.trim() }),
  };

  if (created)
    return (
      <SecretReveal
        title="Project added"
        intro={
          <>
            Put these in <strong>{input.name}</strong>'s server settings now, as <code className="mono">RECIEVR_API_KEY</code> and <code className="mono">RECIEVR_WEBHOOK_SECRET</code>. Never in website code. They're shown only once; if lost, replace them from the project's settings.
          </>
        }
        secrets={[
          { label: "API key", value: created.apiKey, where: "Lets the project's server start checkouts and read payments." },
          { label: "Webhook secret", value: created.webhookSecret, where: "Lets the project's server check that payment updates really came from Recievr." },
        ]}
        onDone={() => go(`/projects/${created.id}/settings`)}
      />
    );

  return (
    <div className="page narrow">
      <header className="page-head">
        <div>
          <a className="back" href="#/projects">
            Projects
          </a>
          <h1 className="h1">{step === "form" ? "Add a project" : "Check before adding"}</h1>
          <p className="muted">{step === "form" ? "One project per site or app that takes payments." : "Money will be sent to this address. Compare it with your wallet now."}</p>
        </div>
        <ol className="steps" aria-label="Steps">
          <li className={step === "form" ? "on" : "done"}>Details</li>
          <li className={step === "review" ? "on" : undefined}>Check</li>
        </ol>
      </header>

      {step === "form" ? (
        <form
          className="panel stack"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            setTried(true);
            if (Object.keys(errors).length === 0) {
              setConfirmed(false);
              setStep("review");
            }
          }}
        >
          <h2 className="h2">The project</h2>
          <div className="grid2">
            <Field label="Name" hint="Shown to customers at checkout." error={show("name")}>
              {(id, dd) => <input id={id} aria-describedby={dd} className="input" value={d.name} onChange={set("name")} placeholder="My store" autoFocus />}
            </Field>
            <Field label="Domain" hint="Shown at checkout so customers know who they're paying." error={show("domain")}>
              {(id, dd) => <input id={id} aria-describedby={dd} className="input" value={d.domain} onChange={(e) => setD({ ...d, domain: e.target.value.toLowerCase() })} placeholder="shop.example.com" autoCapitalize="off" spellCheck={false} />}
            </Field>
          </div>
          <Field label="Webhook address" hint="Where payment updates are sent, on the project's own server." error={show("webhookUrl")}>
            {(id, dd) => <input id={id} aria-describedby={dd} className="input" value={d.webhookUrl} onChange={set("webhookUrl")} placeholder="https://shop.example.com/api/payments" autoCapitalize="off" spellCheck={false} />}
          </Field>
          <Field label="Sites allowed to show the checkout" hint="Only these pages can open the checkout inside themselves. One per line." error={show("origins")}>
            {(id, dd) => <textarea id={id} aria-describedby={dd} className="input" rows={2} value={d.origins} onChange={set("origins")} placeholder="https://shop.example.com" autoCapitalize="off" spellCheck={false} />}
          </Field>

          <h2 className="h2 gap-top">Where the money goes</h2>
          <Field label="Receive as" error={show("asset")}>
            {(id) => (
              <select id={id} className="input" value={d.asset} onChange={set("asset")}>
                {(opts.data?.settlement ?? [{ chain: "arbitrum", chainName: "Arbitrum", symbol: "USDC" }]).map((s) => (
                  <option key={`${s.chain}:${s.symbol}`} value={`${s.chain}:${s.symbol}`}>
                    {s.symbol} on {s.chainName}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label={`Your wallet address on ${chainName}`} hint="Paste it from your wallet. Don't type it, and don't copy it from a past transaction." error={show("address")}>
            {(id, dd) => <input id={id} aria-describedby={dd} className="input mono" value={d.address} onChange={set("address")} placeholder="0x…" autoCapitalize="off" autoComplete="off" spellCheck={false} />}
          </Field>
          {!d.single ? (
            <Field label="Wallet extended public key" hint="Each payment lands at a new address of yours, so nobody who pays you can see your other payments or add up your income. Public key only; a private key is refused." error={show("xpub")}>
              {(id, dd) => <input id={id} aria-describedby={dd} className="input mono" value={d.xpub} onChange={set("xpub")} placeholder="xpub…" autoCapitalize="off" autoComplete="off" spellCheck={false} />}
            </Field>
          ) : null}
          <label className="row small">
            <input type="checkbox" checked={d.single} onChange={(e) => setD({ ...d, single: e.target.checked })} />
            Send every payment to the address above instead
          </label>
          {d.single ? <p className="muted small">Anyone who pays this project once can look up that address and see every other payment to it.</p> : null}
          <div className="row end">
            <Button type="button" onClick={() => go("/projects")}>
              Cancel
            </Button>
            <Button kind="black">Continue</Button>
          </div>
        </form>
      ) : (
        <div className="panel stack">
          <dl className="facts">
            <dt>Name</dt>
            <dd>{input.name}</dd>
            <dt>Domain</dt>
            <dd>{input.domain}</dd>
            <dt>Webhook</dt>
            <dd className="break">{input.webhookUrl}</dd>
            <dt>Allowed sites</dt>
            <dd className="break">{input.allowedOrigins.join(", ")}</dd>
            <dt>Receive as</dt>
            <dd>
              {symbol} on {chainName}
            </dd>
            <dt>Privacy</dt>
            <dd>{input.settlementXpub ? "A fresh address for every payment" : "Every payment to the address below"}</dd>
          </dl>
          <div className="addr-check">
            <span className="label">Settlement address</span>
            <Address value={input.address} />
            <p className="field-hint">Check the highlighted start and end against your wallet. Attackers make addresses that only differ in the middle.</p>
          </div>
          <div className="notice tone-idle">New settlement addresses are used 24 hours after they're added, so a stolen session can't quietly redirect money. Payments in that time wait and are sent after.</div>
          <label className="check">
            <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
            <span>This is my wallet, and I checked the address.</span>
          </label>
          <div className="row end">
            <Button type="button" onClick={() => setStep("form")}>
              Back
            </Button>
            <Button
              kind="black"
              disabled={!confirmed}
              onClick={() =>
                stepUp({
                  title: "Add this project",
                  confirm: "Add project",
                  run: async (proof) => {
                    const r = await api.create(input, proof);
                    toast(`${r.project.name} added.`);
                    setCreated({ id: r.project.id, apiKey: r.apiKey, webhookSecret: r.webhookSecret });
                  },
                })
              }
            >
              Add project
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
