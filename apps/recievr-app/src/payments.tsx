/**
 * Payments across every project, and one payment's full record: what was asked, what arrived on the
 * network and when, what was sent on to the business, and every update sent to its server.
 */
import { Protected } from "./protected";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, ApiError, cancelled, type CardMoney, type OrgRef, type PaymentRecord, type PaymentRow, type Project, type RefundRow, type Tx } from "./api";
import { peek, useKept } from "./cache";
import { Blank, Money, PayGhosts, PayList } from "./pay-list";
import { errText, PAYMENT_STATE, StateTag, tokens, usd } from "./words";
import { Button, CopyButton, Field, Problem, when } from "./ui";

const DAY = 86_400_000;

const FILTERS = {
  all: { label: "All", states: null },
  paid: { label: "Paid", states: ["paid", "converting", "forwarding", "settled", "protected_send", "protected_sent"] },
  waiting: { label: "Waiting", states: ["open", "awaiting_payment", "confirming"] },
  attention: { label: "Needs a look", states: ["underpaid", "held", "failed", "protected_send", "disputed"] },
  closed: { label: "Expired or refunded", states: ["expired", "refunded"] },
} as const;
type Filter = keyof typeof FILTERS;
const RANGES = { 7: "Last 7 days", 30: "Last 30 days", 90: "Last 90 days", 0: "All time" } as const;

type Row = PaymentRow & { project: Project };

/** Every payment of every project, newest first. Shared with Customers and Payouts. */
export function usePayments(org: string) {
  return useKept<Row[]>(
    `payments:${org}`,
    async () => {
      const list = await api.projects(org);
      const all = await Promise.all(list.map((p) => api.payments(org, p.id).then((r) => r.payments.map((x) => ({ ...x, project: p })), () => [] as Row[])));
      return all.flat().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },
    "Couldn't load payments.",
  );
}

export function Payments({ org }: { org: OrgRef }) {
  const { data: rows, error } = usePayments(org.id);
  const { data: list } = useKept<Project[]>(`projects:${org.id}`, () => api.projects(org.id), "Couldn't load projects.");
  const projects = list ?? [];
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [range, setRange] = useState<keyof typeof RANGES>(30);
  const [only, setOnly] = useState("");

  const shown = useMemo(() => {
    const since = range ? Date.now() - range * DAY : 0;
    const states = FILTERS[filter].states as readonly string[] | null;
    const needle = q.trim().toLowerCase();
    return (rows ?? []).filter(
      (r) =>
        (!states || states.includes(r.state)) &&
        (!only || r.project.id === only) &&
        Date.parse(r.createdAt) >= since &&
        (!needle || [r.reference, r.id, r.customer?.email, r.customer?.name, r.customer?.id].some((v) => v?.toLowerCase().includes(needle))),
    );
  }, [rows, q, filter, range, only]);

  const exportCsv = () => {
    const cell = (v: string | number | null) => {
      const s = v === null ? "" : String(v);
      // Neutralise spreadsheet formulas, then quote.
      return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`;
    };
    const head = ["Payment ID", "Order", "Project", "Price (USD)", "Charged (USD)", "Status", "Coin", "Network", "Created"];
    const lines = shown.map((r) => [r.id, r.reference, r.project.name, (r.priceCents / 100).toFixed(2), (r.amountCents / 100).toFixed(2), PAYMENT_STATE[r.state]?.label ?? r.state, r.card ? "Card" : (r.coin?.symbol ?? ""), r.coin?.chainName ?? "", r.createdAt].map(cell).join(","));
    const blob = new Blob([[head.map(cell).join(","), ...lines].join("\r\n")], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `payments-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  const paidTotal = shown.filter((r) => (FILTERS.paid.states as readonly string[]).includes(r.state)).reduce((t, r) => t + r.amountCents, 0);

  return (
    <section className="stack">
      <div className="page-head">
        <div>
          <h1 className="h1">Payments</h1>
          <p className="muted">
            {rows ? `${usd(paidTotal)} paid, ${shown.length} shown` : " "}
          </p>
        </div>
        <button type="button" className="btn btn-soft" onClick={exportCsv} disabled={!shown.length}>
          Export
        </button>
      </div>
      <div className="filters">
        <input className="input search" type="search" placeholder="Search" aria-label="Search payments" value={q} onChange={(e) => setQ(e.target.value)} />
        <select className="input" aria-label="Period" value={range} onChange={(e) => setRange(Number(e.target.value) as keyof typeof RANGES)}>
          {Object.entries(RANGES).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
        {projects.length > 1 ? (
          <select className="input" aria-label="Project" value={only} onChange={(e) => setOnly(e.target.value)}>
            <option value="">All projects</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        ) : null}
      </div>
      <div className="chips" role="group" aria-label="Status">
        {(Object.keys(FILTERS) as Filter[]).map((f) => (
          <button key={f} type="button" className={`chip ${filter === f ? "on" : ""}`} aria-pressed={filter === f} onClick={() => setFilter(f)}>
            {FILTERS[f].label}
          </button>
        ))}
      </div>
      <Problem error={error} />
      {rows || !error ? (
        <div className="panel">
          {!rows ? (
            <PayGhosts n={7} />
          ) : shown.length ? (
            <PayList rows={shown} side={(r) => (projects.length > 1 ? r.project.name : r.card ? (r.card.disputed ? "Card, disputed" : "Card") : r.coin ? `${r.coin.symbol} on ${r.coin.chainName}` : null)} />
          ) : rows.length ? (
            <Blank title="No payments match" text="Try a longer period or another word." />
          ) : (
            <Blank title="No payments yet" text="They show up here the moment they're paid." />
          )}
        </div>
      ) : null}
    </section>
  );
}

/* ---------- one payment ---------- */

const EVENT_WORDS: Record<string, string> = {
  created: "Checkout opened",
  quote_issued: "Customer chose a coin",
  payment_seen: "Payment seen on the network",
  payment_confirmed: "Payment confirmed",
  payment_reorged: "The network dropped the block it was in; waiting for it again",
  conversion_started: "Converting to your payout coin",
  conversion_done: "Converted",
  forward_confirmed: "Sent to your wallet",
  window_closed_short: "Closed with less than the price paid",
  window_closed_empty: "Closed with nothing paid",
  funds_flagged: "Held for review",
  review_released: "Review finished",
  refund_confirmed: "Refunded",
  pipeline_failed: "Stopped; a person is looking at it",
  settled_direct: "Paid straight to your wallet",
};
const UPDATE_WORDS: Record<string, string> = { pending: "Sending", delivered: "Delivered", dead: "Failed", skipped: "Not sent, turned off" };

const short = (v: string) => (v.length > 20 ? `${v.slice(0, 10)}…${v.slice(-8)}` : v);

function TxLink({ tx }: { tx: Tx }) {
  return tx.url ? (
    <a className="mono link" href={tx.url} target="_blank" rel="noreferrer noopener">
      {short(tx.hash)}
    </a>
  ) : (
    <span className="mono">{short(tx.hash)}</span>
  );
}

export function PaymentPage({ org, project, id }: { org: OrgRef; project: string; id: string }) {
  const [p, setP] = useState<PaymentRecord | null>(null);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    api.payment(org.id, project, id).then((r) => (setP(r.payment), setError(null)), (e) => setError(errText(e, "Couldn't load this payment.")));
  }, [org.id, project, id]);
  useEffect(() => {
    load();
    api.projects(org.id).then((l) => setName(l.find((x) => x.id === project)?.name ?? ""), () => {});
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [load, org.id, project]);
  // The list already knows the amount, so the page opens with it instead of an outline.
  const top = p ?? peek<Row[]>(`payments:${org.id}`)?.find((r) => r.id === id) ?? null;
  const d = p?.coin?.decimals ?? null;
  const sym = p?.coin ? ` ${p.coin.symbol}` : "";
  return (
    <section className="stack">
      <div>
        <a className="link back" href="#/payments">
          ‹ Payments
        </a>
        <div className="slip" data-thing={id}>
          <div className="slip-card pay-top">
          <h1 className="h1 big num">{top ? <Money cents={top.amountCents} /> : <span className="ghost" style={{ width: 150, height: 38 }} />}</h1>
            {top ? <p className="muted">For {top.reference}</p> : <span className="ghost" style={{ width: 120, height: 16 }} />}
          </div>
          <div className="slip-foot">
            {top ? <StateTag map={PAYMENT_STATE} state={top.state} /> : <span className="ghost" style={{ width: 70, height: 14 }} />}
            <span>{name}</span>
          </div>
        </div>
      </div>
      <Problem error={error} />
      {!p && !error ? <div className="panel"><PayGhosts n={4} /></div> : null}
      {p ? (
        <>
          {p.hold ? <Protected org={org.id} project={project} id={p.id} hold={p.hold} onChange={load} /> : null}
          {p.delivery ? (
            <div className="panel stack-sm">
              <div className="row between">
                <h2 className="h2">Deliver to</h2>
                <CopyButton value={`${p.delivery.name}\n${p.delivery.contact}\n${p.delivery.address}`} />
              </div>
              <p className="strong">{p.delivery.name}</p>
              <p>{p.delivery.contact}</p>
              <p className="pre-line">{p.delivery.address}</p>
            </div>
          ) : null}
          {p.privateDetails ? <p className="muted small">Buyer details are private to owners, admins and finance.</p> : null}
          <div className="panel">
            <h2 className="h2">Details</h2>
            <dl className="details">
              <div>
                <dt>Payment ID</dt>
                <dd className="row">
                  <span className="mono">{p.id}</span>
                  <CopyButton value={p.id} kind="ghost" />
                </dd>
              </div>
              <div>
                <dt>Price</dt>
                <dd>{usd(p.priceCents)}</dd>
              </div>
              {p.customerFeeCents > 0 ? (
                <div>
                  <dt>Service fee, paid by the customer</dt>
                  <dd>{usd(p.customerFeeCents)}</dd>
                </div>
              ) : null}
              <div>
                <dt>Charged</dt>
                <dd>{usd(p.amountCents)}</dd>
              </div>
              {p.receivedCents !== null ? (
                <div>
                  <dt>Received</dt>
                  <dd>
                    {usd(p.receivedCents)}
                    {p.receivedCents - p.amountCents >= 1 ? <span className="muted"> ({usd(p.receivedCents - p.amountCents)} extra)</span> : null}
                  </dd>
                </div>
              ) : null}
              <div>
                <dt>Paid with</dt>
                <dd>{p.hold ? "Their wallet, protected" : p.card ? `Card, through ${p.card.provider}` : p.coin ? `${p.coin.symbol} on ${p.coin.chainName}` : "Not chosen yet"}</dd>
              </div>
              {p.quotedAmount ? (
                <div>
                  <dt>Amount asked</dt>
                  <dd className="num">
                    {tokens(p.quotedAmount, d)}
                    {sym}
                  </dd>
                </div>
              ) : null}
              {p.how ? (
                <div>
                  <dt>How</dt>
                  <dd>{p.how === "address" ? "Sent to a payment address" : p.how === "local" ? "Paid with local money" : "Paid from a connected wallet"}</dd>
                </div>
              ) : null}
              {p.depositAddress ? (
                <div>
                  <dt>Payment address</dt>
                  <dd className="mono break">{p.depositAddress}</dd>
                </div>
              ) : null}
              {p.payTo && !p.card ? (
                <div>
                  <dt>Pays out to</dt>
                  <dd>
                    <span className="mono break">{p.payTo}</span>
                    {p.settlesIn ? <span className="muted"> ({p.settlesIn.symbol} on {p.settlesIn.chainName})</span> : null}
                  </dd>
                </div>
              ) : null}
              <div>
                <dt>Opened</dt>
                <dd>{when(p.createdAt)}</dd>
              </div>
              <div>
                <dt>{Date.parse(p.expiresAt) < Date.now() ? "Closed for payment" : "Open for payment until"}</dt>
                <dd>{when(p.expiresAt)}</dd>
              </div>
              {p.linkId ? (
                <div>
                  <dt>From payment link</dt>
                  <dd className="mono">{p.linkId}</dd>
                </div>
              ) : null}
              {p.customer ? (
                <div>
                  <dt>Customer</dt>
                  <dd>
                    <a className="link" href={`#/customers/${encodeURIComponent(customerKey(p.customer))}`}>
                      {p.customer.name ?? p.customer.email ?? p.customer.id}
                    </a>
                    {p.customer.name && p.customer.email ? <span className="muted"> {p.customer.email}</span> : null}
                  </dd>
                </div>
              ) : null}
              {p.payer ? (
                <div>
                  <dt>Payer</dt>
                  <dd>
                    {p.payer.name}, {p.payer.country}
                  </dd>
                </div>
              ) : null}
            </dl>
          </div>

          {["paid", "converting", "forwarding", "settled"].includes(p.state) ? <Proof org={org.id} project={project} sid={p.id} /> : null}

          {p.card ? <CardMoneyPanel card={p.card} /> : null}
          {p.paidTwiceByCard ? <p className="notice tone-warn">The customer also paid this by card. Refund that one in your card account.</p> : null}

          {p.card || p.hold ? null : <div className="panel">
            <h2 className="h2">On the network</h2>
            {p.deposits.length + p.walletPayments.length + p.sentToYou.length + p.sentPending.length === 0 ? (
              <p className="empty-line">Nothing on the network yet.</p>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">What</th>
                    <th scope="col">Transaction</th>
                    <th scope="col" className="num">
                      Amount
                    </th>
                    <th scope="col">Confirmations</th>
                  </tr>
                </thead>
                <tbody>
                  {p.deposits.map((t) => (
                    <tr key={`d${t.hash}`}>
                      <td>{t.counted ? "Customer paid" : "Customer paid (not counted)"}</td>
                      <td>
                        <TxLink tx={t} />
                      </td>
                      <td className="num">
                        {tokens(t.amount, d)}
                        {sym}
                      </td>
                      <td>{t.confirmations}</td>
                    </tr>
                  ))}
                  {p.walletPayments.map((t) => (
                    <tr key={`w${t.hash}`}>
                      <td>{t.counted ? "Customer paid from a wallet" : "Wallet payment (not counted)"}</td>
                      <td>
                        <TxLink tx={t} />
                      </td>
                      <td className="num">
                        {tokens(t.amount, d)}
                        {sym}
                      </td>
                      <td>-</td>
                    </tr>
                  ))}
                  {p.sentToYou.map((t) => (
                    <tr key={`s${t.hash}`}>
                      <td>Sent to your wallet</td>
                      <td>
                        <TxLink tx={t} />
                      </td>
                      <td className="num">{tokens(t.amount, p.settlesIn?.decimals ?? null)}{p.settlesIn ? ` ${p.settlesIn.symbol}` : ""}</td>
                      <td>{t.confirmations}</td>
                    </tr>
                  ))}
                  {p.sentPending.map((t) => (
                    <tr key={`p${t.hash}`}>
                      <td>Sending to your wallet</td>
                      <td>
                        <TxLink tx={t} />
                      </td>
                      <td className="num">-</td>
                      <td>0</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {p.duplicates.length ? (
              <p className="notice tone-warn" style={{ marginTop: 12 }}>
                The customer paid more than once. Refund {p.duplicates.length === 1 ? "this extra payment" : "these extra payments"}: {p.duplicates.map((t) => short(t.hash)).join(", ")}.
              </p>
            ) : null}
          </div>}

          {p.card || p.state === "refunded" ? null : p.state === "settled" || p.refunds.length ? <Refunds org={org} project={project} p={p} onChange={load} /> : null}

          <div className="grid2">
            <div className="panel">
              <h2 className="h2">Timeline</h2>
              <ol className="timeline">
                {[...p.history].reverse().filter((h) => !p.card || (h.event !== "quote_issued" && h.event !== "settled_direct")).map((h, i) => (
                  <li key={i}>
                    <span>{EVENT_WORDS[h.event] ?? PAYMENT_STATE[h.state]?.label ?? "Updated"}</span>
                    <span className="muted small">{when(h.at)}</span>
                  </li>
                ))}
              </ol>
            </div>
            {p.webhooks.length && p.webhooks.every((w) => w.status === "skipped") ? null : (
            <div className="panel">
              <h2 className="h2">Updates sent to your server</h2>
              {p.webhooks.length === 0 ? (
                <p className="empty-line">None yet.</p>
              ) : (
                <ul className="rows">
                  {p.webhooks.map((w) => (
                    <li key={w.id} className="row between">
                      <span>
                        <span className="mono small">{w.type}</span>
                        <span className="muted small"> · {when(w.createdAt)}</span>
                      </span>
                      <span className={`badge tone-${w.status === "delivered" ? "ok" : w.status === "dead" ? "bad" : "wait"}`}>
                        {UPDATE_WORDS[w.status]}
                        {w.attempts > 1 ? `, ${w.attempts} tries` : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            )}
          </div>
        </>
      ) : null}
    </section>
  );
}

/** Card money can go back long after the sale, so this says plainly where it stands. */
function CardMoneyPanel({ card }: { card: CardMoney }) {
  return (
    <div className="panel">
      <h2 className="h2">{card.disputed ? "Disputed" : card.refundedCents ? "Refunds" : "Paid into your card account"}</h2>
      {card.disputed ? (
        <p className="notice tone-warn">The buyer asked their bank for the money back. Answer in {card.provider} before its deadline, or the bank decides without you.</p>
      ) : (
        <p className="muted">
          {card.refundedCents ? `${usd(card.refundedCents)} of ${usd(card.amountCents)} refunded. ` : ""}Refund it in {card.provider}, and it shows here by itself. A buyer can dispute a card payment for about 120 days.
        </p>
      )}
    </div>
  );
}

/** One customer across payments: the business's own id, else the email, else the name. */
export const customerKey = (c: { id?: string; email?: string; name?: string }) => (c.id ? `id:${c.id}` : c.email ? `email:${c.email}` : `name:${c.name ?? ""}`);

const REFUND_STATE: Record<RefundRow["status"], { label: string; tone: string }> = {
  asking: { label: "Waiting for the customer's address", tone: "wait" },
  waiting: { label: "Waiting for your transfer", tone: "wait" },
  confirmed: { label: "Refunded", tone: "ok" },
  cancelled: { label: "Cancelled", tone: "idle" },
};

/**
 * Refunds. Paid money is in the business's own wallet, so the business sends the refund itself;
 * Recievr says exactly what to send and then checks the transaction on the network.
 */
function Refunds({ org, project, p, onChange }: { org: OrgRef; project: string; p: PaymentRecord; onChange: () => void }) {
  const [amount, setAmount] = useState("");
  const [to, setTo] = useState("");
  // The customer gives their own address through a link, so nobody types it for them.
  const [ask, setAsk] = useState(true);
  const [links, setLinks] = useState<Record<string, string>>({});
  const [hash, setHash] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const cents = Math.round(Number(amount.replace(/[$,\s]/g, "")) * 100);
  const run = async (what: string, fn: () => Promise<void>, fallback: string) => {
    setBusy(what);
    setError(null);
    setNote(null);
    try {
      await fn();
    } catch (e) {
      setError(errText(e, fallback));
    } finally {
      setBusy("");
    }
  };
  const coin = p.settlesIn;
  return (
    <div className="panel stack">
      <div>
        <h2 className="h2">Refunds</h2>
        <p className="muted small">
          You send it from your wallet. We check it arrived.
          {p.refundedCents ? ` Refunded so far: ${usd(p.refundedCents)}.` : ""}
        </p>
      </div>
      {p.refunds.length ? (
        <ul className="rows">
          {p.refunds.map((r) => (
            <li key={r.id} className="stack-sm refund">
              <div className="row between">
                <strong>{usd(r.amountCents)}</strong>
                <span className={`badge tone-${REFUND_STATE[r.status].tone}`}>{REFUND_STATE[r.status].label}</span>
              </div>
              {r.status === "asking" ? (
                <>
                  <p className="small">Send this only to the customer. Whoever opens it chooses where the refund goes.</p>
                  <div className="row">
                    {links[r.id] ? (
                      <>
                        <span className="mono small break grow">{links[r.id]}</span>
                        <CopyButton value={links[r.id] as string} />
                      </>
                    ) : (
                      <Button
                        kind="ink"
                        className="btn-sm"
                        busy={busy === `l:${r.id}`}
                        onClick={() =>
                          void run(`l:${r.id}`, async () => {
                            const res = await api.refundLink(org.id, project, p.id, r.id, await api.proof());
                            setLinks((l) => ({ ...l, [r.id]: res.askUrl }));
                          }, "Couldn't get the link.")
                        }
                      >
                        Show refund link
                      </Button>
                    )}
                    <Button
                      kind="ghost"
                      className="btn-sm"
                      busy={busy === `x:${r.id}`}
                      onClick={() =>
                        confirm("Cancel this refund? The link stops working.") &&
                        void run(`x:${r.id}`, async () => {
                          await api.cancelRefund(org.id, project, p.id, r.id, await api.proof());
                          onChange();
                        }, "Couldn't cancel it.")
                      }
                    >
                      Cancel
                    </Button>
                  </div>
                </>
              ) : r.status === "waiting" ? (
                <>
                  <p className="small">
                    From your wallet, send exactly <strong>{r.decimals !== null ? tokens(r.amount, r.decimals) : r.amount} {r.symbol}</strong> on {r.chainName} to:
                  </p>
                  <div className="row">
                    <span className="mono small break">{r.to}</span>
                    <CopyButton value={r.to} />
                  </div>
                  <div className="row">
                    <input className="input grow mono" aria-label="Transaction ID" placeholder="Paste the transaction ID once it's sent" value={hash[r.id] ?? ""} onChange={(e) => setHash((h) => ({ ...h, [r.id]: e.target.value }))} />
                    <Button
                      kind="ink"
                      className="btn-sm"
                      busy={busy === `c:${r.id}`}
                      disabled={!(hash[r.id] ?? "").trim()}
                      onClick={() =>
                        void run(`c:${r.id}`, async () => {
                          const res = await api.confirmRefund(org.id, project, p.id, r.id, (hash[r.id] ?? "").trim(), await api.proof());
                          if (res.status === "confirmed") onChange();
                          else setNote(res.problem ?? "Not confirmed yet.");
                        }, "Couldn't check the transfer.")
                      }
                    >
                      Check transfer
                    </Button>
                    <Button
                      kind="ghost"
                      className="btn-sm"
                      busy={busy === `x:${r.id}`}
                      onClick={() =>
                        confirm("Cancel this refund? Only do this if you haven't sent it.") &&
                        void run(`x:${r.id}`, async () => {
                          await api.cancelRefund(org.id, project, p.id, r.id, await api.proof());
                          onChange();
                        }, "Couldn't cancel it.")
                      }
                    >
                      Cancel
                    </Button>
                  </div>
                </>
              ) : r.tx ? (
                <p className="small muted">
                  Sent to <span className="mono">{short(r.to)}</span> in <TxLink tx={r.tx} />
                  {r.confirmedAt ? `, ${when(r.confirmedAt)}` : ""}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {p.refundable > 0 ? (
        <form
          className="stack-sm"
          onSubmit={(e) => {
            e.preventDefault();
            void run("new", async () => {
              const res = await api.startRefund(org.id, project, p.id, cents, ask ? null : to.trim(), await api.proof());
              if (res.askUrl) setLinks((l) => ({ ...l, [res.refund.id]: res.askUrl as string }));
              setAmount("");
              setTo("");
              onChange();
            }, "Couldn't start the refund.");
          }}
        >
          <div className="row">
            <Field label="Amount, dollars">{(id) => <input id={id} className="input" inputMode="decimal" required value={amount} onChange={(e) => setAmount(e.target.value)} placeholder={(p.refundable / 100).toFixed(2)} />}</Field>
            {!ask ? <Field label={`Customer's ${coin ? `${coin.symbol} address on ${coin.chainName}` : "address"}`}>{(id) => <input id={id} className="input mono" required value={to} onChange={(e) => setTo(e.target.value)} />}</Field> : null}
          </div>
          <label className="row small">
            <input type="checkbox" checked={ask} onChange={(e) => setAsk(e.target.checked)} />
            Ask the customer for their address with a link
          </label>
          <p className="muted small">
            Up to {usd(p.refundable)}.{" "}
            {ask ? "They enter their own address." : `Ask the customer for an address on this network that can take ${coin?.symbol ?? "this coin"}, or the money is lost.`}
          </p>
          <Problem error={cents > p.refundable ? `That's more than the ${usd(p.refundable)} left to refund.` : null} />
          <div>
            <Button kind="soft" className="btn-sm" type="submit" busy={busy === "new"} disabled={!(cents > 0) || cents > p.refundable || (!ask && !to.trim())}>
              {ask ? "Make a refund link" : "Start a refund"}
            </Button>
          </div>
        </form>
      ) : null}
      {note ? (
        <p className="small" role="status">
          {note}
        </p>
      ) : null}
      <Problem error={error} />
    </div>
  );
}

/** A link to send to anyone who needs to know the payment is real: a courier, a branch, the customer. */
function Proof({ org, project, sid }: { org: string; project: string; sid: string }) {
  const [url, setUrl] = useState("");
  const [state, setState] = useState<"" | "busy" | "copied">("");
  const [error, setError] = useState<string | null>(null);
  const get = async () => {
    setState("busy");
    setError(null);
    try {
      const r = await api.proofLink(org, project, sid);
      setUrl(r.url);
      await navigator.clipboard?.writeText(r.url).then(() => setState("copied"), () => setState(""));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Couldn't make the link.");
      setState("");
    }
  };
  return (
    <div className="panel stack-sm">
      <h2 className="h2">Proof of payment</h2>
      <p className="muted">For a courier or colleague. Checked live, and never shows your wallet.</p>
      <Problem error={error} />
      {url ? <p className="mono break small">{url}</p> : null}
      <div>
        <Button kind="soft" busy={state === "busy"} onClick={() => void get()}>
          {state === "copied" ? "Copied" : url ? "Copy proof link" : "Get proof link"}
        </Button>
      </div>
    </div>
  );
}
