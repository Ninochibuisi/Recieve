import { formatUsd } from "@covanto/core/amounts";
import { useEffect, useMemo, useRef, useState } from "react";
import type { CheckoutApi, PayOption, SessionView } from "../api";
import { useToast } from "../ui/feedback";
import { Chevron, CloseIcon, SearchIcon, TokenGlyph } from "../ui/primitives";
import { ToPill } from "../ui/sheet";

const POPULAR_PICKS: [string, string][] = [
  ["USDC", "arbitrum"],
  ["USDT", "tron"],
  ["ETH", "ethereum"],
  ["BTC", "bitcoin"],
  ["SOL", "solana"],
  ["BNB", "bsc"],
];

/** First screen: the amount, who it goes to, and the coin to pay with. One tap to continue. */
export function Choose({ session, onChoose, busy, api }: { session: SessionView; onChoose: (o: PayOption) => void; busy: string | null; api: CheckoutApi }) {
  const [sheet, setSheet] = useState(false);
  const all = session.options;
  const popular = POPULAR_PICKS.map(([sym, chain]) => all.find((o) => o.symbol === sym && o.chain === chain)).filter((o): o is PayOption => !!o);
  const tiles = popular.length >= 3 ? popular : all.slice(0, 6);
  const chainCount = new Set(all.map((o) => o.chain)).size;

  return (
    <section className="flow">
      <div className="hero">
        <ToPill session={session} />
        <div className="hero-label">Amount due</div>
        <div className="hero-amount num due-amount">{formatUsd(session.amountCents)}</div>
        <div className="hero-sub">{session.reference}</div>
      </div>

      <div className="sheet-card">
        <div className="card-label">Pay with</div>
        <div className="popular">
          {tiles.map((o) => (
            <button key={o.id} className="pop" onClick={() => onChoose(o)} disabled={busy !== null} aria-label={`${o.symbol} on ${o.chainName}`}>
              <TokenGlyph symbol={o.symbol} chain={o.chain} size={32} />
              <span className="pop-sym">{o.symbol}</span>
              <span className="pop-net">{o.chainName}</span>
              {busy === o.id && <span className="pop-busy" aria-hidden="true" />}
            </button>
          ))}
        </div>
        <button className="more-row" onClick={() => setSheet(true)} disabled={busy !== null}>
          <span className="more-icon">
            <SearchIcon />
          </span>
          <span className="grow">
            <span className="more-title">More coins</span>
            <span className="more-sub">
              {all.length} coins and tokens on {chainCount} networks
            </span>
          </span>
          <Chevron />
        </button>
      </div>

      {sheet && <CoinSheet session={session} api={api} busy={busy} onClose={() => setSheet(false)} onChoose={onChoose} />}
    </section>
  );
}

/** Every coin, searchable, in a sheet over the page. */
function CoinSheet({ session, api, busy, onClose, onChoose }: { session: SessionView; api: CheckoutApi; busy: string | null; onClose: () => void; onChoose: (o: PayOption) => void }) {
  const notify = useToast();
  const [query, setQuery] = useState("");
  const [network, setNetwork] = useState("all");
  const [checking, setChecking] = useState(false);
  const [rejected, setRejected] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const q = query.trim();
  const walletAvailable = session.options.some((o) => o.modes.includes("wallet"));
  const isAddress = walletAvailable && /^0x[0-9a-fA-F]{40}$/.test(q);

  useEffect(() => {
    input.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const list = useMemo(() => {
    const needle = q.toLowerCase();
    return session.options.filter((o) => (network === "all" || o.chain === network) && (!needle || isAddress || `${o.symbol} ${o.name} ${o.chainName}`.toLowerCase().includes(needle)));
  }, [session.options, network, q, isAddress]);

  const checkCustom = async () => {
    setChecking(true);
    setRejected(null);
    const target = session.networks.find((n) => n.walletMode && n.id === network)?.id ?? "arbitrum";
    const r = await api.checkToken(target, q);
    setChecking(false);
    if (r.ok) onChoose(r.option);
    else {
      setRejected(r.message);
      notify("warn", "This token can't be used", r.message);
    }
  };

  return (
    <div className="scrim" onClick={onClose}>
      <div className="coin-sheet" role="dialog" aria-modal="true" aria-label="Choose a coin" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-head">
          <h2 className="sheet-title">Choose a coin</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            <CloseIcon />
          </button>
        </div>
        <label className="search">
          <SearchIcon />
          <input
            ref={input}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setRejected(null);
            }}
            placeholder={walletAvailable ? "Search, or paste a token address" : "Search coins and tokens"}
            aria-label="Search coins and tokens"
            spellCheck={false}
            autoComplete="off"
          />
        </label>
        <div className="chips" role="radiogroup" aria-label="Network">
          <button role="radio" aria-checked={network === "all"} className={network === "all" ? "on" : ""} onClick={() => setNetwork("all")}>
            All
          </button>
          {session.networks.map((n) => (
            <button key={n.id} role="radio" aria-checked={network === n.id} className={network === n.id ? "on" : ""} onClick={() => setNetwork(n.id)}>
              {n.name}
            </button>
          ))}
        </div>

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
          <ul className="token-list">
            {list.map((o) => (
              <li key={o.id}>
                <button className={`token ${busy === o.id ? "is-busy" : ""}`} onClick={() => onChoose(o)} disabled={busy !== null}>
                  <TokenGlyph symbol={o.symbol} chain={o.chain} />
                  <span className="token-text">
                    <span className="token-symbol">{o.symbol}</span>
                    <span className="token-name">{o.name}</span>
                  </span>
                  <span className="net-chip">{o.chainName}</span>
                  {busy === o.id ? <span className="btn-spinner dark" aria-label="Getting price" /> : null}
                </button>
              </li>
            ))}
            {list.length === 0 && <li className="empty small muted">Nothing matches "{q}". Try a name like USDC or Bitcoin.</li>}
          </ul>
        )}
      </div>
    </div>
  );
}
