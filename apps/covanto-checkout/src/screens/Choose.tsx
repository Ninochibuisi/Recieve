import { formatUsd } from "@covanto/core/amounts";
import { useMemo, useState } from "react";
import type { CheckoutApi, Mode, PayOption, SessionView } from "../api";
import { haptic, useToast } from "../ui/feedback";
import { Chevron, QrIcon, SearchIcon, TokenGlyph, WalletIcon } from "../ui/primitives";

const POPULAR_PICKS: [string, string][] = [
  ["USDC", "arbitrum"],
  ["USDT", "tron"],
  ["ETH", "ethereum"],
  ["BTC", "bitcoin"],
  ["SOL", "solana"],
  ["BNB", "bsc"],
];

/** The one number that matters, set large. */
function Amount({ session }: { session: SessionView }) {
  return (
    <div className="due">
      <div className="due-label">Amount due</div>
      <div className="due-amount num">{formatUsd(session.amountCents)}</div>
      <div className="due-ref">{session.reference}</div>
    </div>
  );
}

export function Choose({
  session,
  mode,
  setMode,
  onChoose,
  busy,
  api,
}: {
  session: SessionView;
  mode: Mode;
  setMode: (m: Mode) => void;
  onChoose: (o: PayOption) => void;
  busy: string | null;
  api: CheckoutApi;
}) {
  const notify = useToast();
  const [query, setQuery] = useState("");
  const [network, setNetwork] = useState<string>("all");
  const [checking, setChecking] = useState(false);
  const [rejected, setRejected] = useState<string | null>(null);
  const q = query.trim();
  const walletAvailable = session.options.some((o) => o.modes.includes("wallet"));
  const isAddress = mode === "wallet" && /^0x[0-9a-fA-F]{40}$/.test(q);

  // Every coin is findable from either tab. Ones that can only be sent to an
  // address are marked, and picking one switches the method automatically.
  const networks = session.networks;
  const all = session.options;
  const list = useMemo(() => {
    const needle = q.toLowerCase();
    const hits = all.filter((o) => (network === "all" || o.chain === network) && (!needle || isAddress || `${o.symbol} ${o.name} ${o.chainName}`.toLowerCase().includes(needle)));
    // Tokens that work with the chosen method first.
    return hits.slice().sort((a, b) => Number(b.modes.includes(mode)) - Number(a.modes.includes(mode)));
  }, [all, network, q, isAddress, mode]);
  const showPopular = !q && network === "all";
  // One tile per coin, on its most common network.
  const popular = showPopular
    ? POPULAR_PICKS.map(([sym, chain]) => all.find((o) => o.symbol === sym && o.chain === chain)).filter((o): o is PayOption => !!o)
    : [];
  const chainCount = new Set(all.map((o) => o.chain)).size;

  const switchMode = (m: Mode) => {
    if (m === mode) return;
    haptic("tap");
    setMode(m);
    setNetwork("all");
    setRejected(null);
    notify("info", m === "wallet" ? "Pay from your wallet" : "Send to an address", m === "wallet" ? "Converted and paid in one approval." : "Works from any wallet or exchange.");
  };

  const checkCustom = async () => {
    setChecking(true);
    setRejected(null);
    // The token is looked up on the network the customer filtered to, or Arbitrum.
    const target = session.networks.find((n) => n.walletMode && n.id === network)?.id ?? "arbitrum";
    const r = await api.checkToken(target, q);
    setChecking(false);
    if (r.ok) {
      notify("success", `${r.option.symbol} accepted`, "Getting your price.");
      onChoose(r.option);
    } else {
      setRejected(r.message);
      notify("warn", "This token can't be used", r.message);
    }
  };

  return (
    <>
    <aside className="pane summary">
      <Amount session={session} />
      <ul className="promise">
        <li>
          <b>Pay with what you hold.</b> {all.length} coins and tokens on {chainCount} networks.
        </li>
        <li>
          <b>Price locked first.</b> You see the exact amount before anything moves.
        </li>
        <li>
          <b>{session.merchantName} is paid in {session.settlement.symbol}.</b> Converted for you, in the same step.
        </li>
      </ul>
    </aside>
    <section className="pane main">

      {walletAvailable && (
      <div className="seg" role="tablist" aria-label="How you want to pay">
        <button role="tab" aria-selected={mode === "wallet"} className={mode === "wallet" ? "on" : ""} onClick={() => switchMode("wallet")}>
          <WalletIcon /> Pay from wallet
        </button>
        <button role="tab" aria-selected={mode === "deposit"} className={mode === "deposit" ? "on" : ""} onClick={() => switchMode("deposit")}>
          <QrIcon /> Send to address
        </button>
      </div>
      )}

      <div className="chips" role="radiogroup" aria-label="Network">
        <button role="radio" aria-checked={network === "all"} className={network === "all" ? "on" : ""} onClick={() => setNetwork("all")}>
          All networks
        </button>
        {networks.map((n) => (
          <button key={n.id} role="radio" aria-checked={network === n.id} className={network === n.id ? "on" : ""} onClick={() => setNetwork(n.id)}>
            {n.name}
          </button>
        ))}
      </div>

      <label className="search">
        <SearchIcon />
        <input
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setRejected(null);
          }}
          placeholder={mode === "wallet" ? "Search, or paste a token address" : "Search coins and tokens"}
          aria-label="Search coins and tokens"
          spellCheck={false}
          autoComplete="off"
        />
        {query && (
          <button className="search-clear" onClick={() => setQuery("")} aria-label="Clear search">
            Clear
          </button>
        )}
      </label>

      {isAddress ? (
        <div className="custom">
          <div className="custom-title">Pay with this token</div>
          <div className="mono small muted break">{q}</div>
          <p className="small muted">We'll check it has enough trading to price fairly and that it moves amounts exactly.</p>
          {rejected && <div className="notice warn">{rejected}</div>}
          <button className="btn btn-soft btn-block" onClick={checkCustom} disabled={checking}>
            {checking && <span className="btn-spinner dark" aria-hidden="true" />}
            {checking ? "Checking this token..." : "Check and get a price"}
          </button>
        </div>
      ) : (
        <div className="tokens">
          {popular.length > 0 && (
            <>
              <div className="group-label">Popular</div>
              <div className="popular">
                {popular.map((o) => (
                  <button key={o.id} className="pop" onClick={() => onChoose(o)} disabled={busy !== null} aria-label={`${o.symbol} on ${o.chainName}`}>
                    <TokenGlyph symbol={o.symbol} chain={o.chain} size={30} />
                    <span className="pop-sym">{o.symbol}</span>
                    <span className="pop-net">{o.chainName}</span>
                    {busy === o.id && <span className="pop-busy" aria-hidden="true" />}
                  </button>
                ))}
              </div>
            </>
          )}
          <div className="group-label">
            {showPopular ? "All coins and tokens" : "Results"}
            <span className="count">{showPopular ? `${all.length} on ${chainCount} networks` : list.length}</span>
          </div>
          <ul className="token-list">
            {list.map((o) => (
              <li key={o.id}>
                <button className={`token ${busy === o.id ? "is-busy" : ""}`} onClick={() => onChoose(o)} disabled={busy !== null}>
                  <TokenGlyph symbol={o.symbol} chain={o.chain} />
                  <span className="token-text">
                    <span className="token-symbol">{o.symbol}</span>
                    <span className="token-name">{o.name}</span>
                  </span>
                  <span className="token-meta">
                    <span className="net-chip">{o.chainName}</span>
                    {!o.modes.includes(mode) && <span className="via">Send to address</span>}
                  </span>
                  {busy === o.id ? <span className="btn-spinner dark" aria-label="Getting price" /> : <Chevron />}
                </button>
              </li>
            ))}
            {list.length === 0 && <li className="empty small muted">Nothing matches "{q}". Try a name like USDC or Bitcoin.</li>}
          </ul>
        </div>
      )}
    </section>
    </>
  );
}
