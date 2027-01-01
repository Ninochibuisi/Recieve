import { T, t } from "../i18n";
import { PayerDetails } from "./Payer";
import { formatUsd } from "@recievr/core/amounts";
import { useEffect, useMemo, useRef, useState } from "react";
import type { CheckoutApi, Network, PayOption, SessionView } from "../api";
import { useToast } from "../ui/feedback";
import { methodName } from "../local-money";
import { BankIcon, BackIcon, CardIcon, Chevron, CloseIcon, SearchIcon, TokenGlyph, humanEta } from "../ui/primitives";
import { PayCard, ToPill, useSheet } from "../ui/sheet";
import { localPrice } from "../local-price";

/** One coin, on every network it can be paid on. */
export type Asset = { symbol: string; name: string; options: PayOption[] };

const POPULAR = ["USDC", "USDT", "ETH", "BTC", "SOL", "BNB"];
const FEE_RANK = { low: 0, medium: 1, high: 2 } as const;
const FEE_TEXT = { low: "Low fee", medium: "Medium fee", high: "High fee" } as const;

/** Groups the options by coin: USDC once, with all its networks under it. */
export function groupAssets(options: PayOption[]): Asset[] {
  const by = new Map<string, Asset>();
  for (const o of options) {
    const a = by.get(o.symbol) ?? { symbol: o.symbol, name: o.name, options: [] };
    a.options.push(o);
    by.set(o.symbol, a);
  }
  const rank = (a: Asset) => {
    const p = POPULAR.indexOf(a.symbol);
    return p >= 0 ? p : a.options[0]?.stable ? 50 : 100;
  };
  return [...by.values()].sort((a, b) => rank(a) - rank(b) || a.symbol.localeCompare(b.symbol));
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const LAST_KEY = "recievr:last-coin";
const readLast = () => {
  try {
    return localStorage.getItem(LAST_KEY);
  } catch {
    return null;
  }
};
const saveLast = (symbol: string) => {
  try {
    localStorage.setItem(LAST_KEY, symbol);
  } catch {
    /* private window: nothing to remember */
  }
};

/** The short list on the first screen: the coin used last time, then the most used. */
export function shortList(assets: Asset[], last: string | null, max = 5): Asset[] {
  const lastAsset = last ? assets.find((a) => a.symbol === last) : undefined;
  const popular = assets.filter((a) => POPULAR.includes(a.symbol));
  const base = popular.length >= 3 ? popular : assets;
  return [...(lastAsset ? [lastAsset] : []), ...base.filter((a) => a !== lastAsset)].slice(0, max);
}

/** First screen: the amount, who it goes to, and the coin. The network comes next. */
export function Choose({ session, onChoose, onLocal, onCard, busy, api }: { onLocal: () => void; onCard: () => void; session: SessionView; onChoose: (o: PayOption) => void; busy: string | null; api: CheckoutApi }) {
  const local = localPrice(session.amountCents, session.localRates, navigator.languages ?? [navigator.language]);
  const due = formatUsd(session.amountCents);
  const [needsPayer, setNeedsPayer] = useState(session.payerDetails === "needed");
  const assets = useMemo(() => groupAssets(session.options), [session.options]);
  const [sheet, setSheet] = useState<null | { asset: Asset | null }>(null);
  const [last] = useState(readLast);
  const shown = useMemo(() => shortList(assets, last), [assets, last]);
  const rest = assets.length - shown.length;

  const choose = (o: PayOption) => {
    saveLast(o.symbol);
    onChoose(o);
  };
  const pickAsset = (a: Asset) => {
    if (a.options.length === 1) choose(a.options[0] as PayOption);
    else setSheet({ asset: a });
  };

  return (
    <section className="flow">
      <PayCard session={session}>
        <ToPill session={session} />
        <div className="hero-label">{t("Amount due")}</div>
        <div className="hero-amount num due-amount">
          {due.slice(0, -3)}
          <span className="cents">{due.slice(-3)}</span>
        </div>
        {local && <p className="local-price">{t("About {amount} at the rate of {date}. Source: ECB.", local)}</p>}
        <div className="hero-sub">
          {session.reference}
          {session.feeCents ? t(" · includes {feeCents} service fee", { feeCents: formatUsd(session.feeCents) }) : ""}
        </div>
      </PayCard>

      {needsPayer ? <PayerDetails api={api} onDone={() => setNeedsPayer(false)} /> : null}
      <div className="sheet-card pay-card" hidden={needsPayer}>
        <h2 className="card-label">{t("Pay with")}</h2>
        <ul className="coin-list">
          {session.card ? (
            <li>
              <button className={`coin-row ${busy === "card" ? "is-busy" : ""}`} onClick={onCard} disabled={busy !== null}>
                <span className="bank-icon" aria-hidden="true">
                  <CardIcon />
                </span>
                <span className="grow">
                  <span className="coin-sym">{t("Card")}</span>
                  <span className="coin-name">{session.card.wallets.length ? session.card.wallets.join(", ") : t("On a secure card page")}</span>
                </span>
                {session.card.amountCents !== session.amountCents ? <span className="coin-net num">{formatUsd(session.card.amountCents)}</span> : null}
                {busy === "card" ? <span className="btn-spinner dark" aria-label={t("Opening")} /> : <Chevron />}
              </button>
            </li>
          ) : null}
          {session.localMoney ? (
            <li>
              <button className="coin-row" onClick={onLocal} disabled={busy !== null}>
                <span className="bank-icon" aria-hidden="true">
                  <BankIcon />
                </span>
                <span className="grow">
                  <span className="coin-sym">{t("Bank transfer")}</span>
                  <span className="coin-name">{t("From your bank app")}</span>
                </span>
                <span className="coin-net">{session.localMoney.countries.length === 1 ? methodName(session.localMoney.countries[0]?.methods[0] ?? "") : t("{n} countries", { n: session.localMoney.countries.length })}</span>
                <Chevron />
              </button>
            </li>
          ) : null}
          {shown.map((a) => {
            const one = a.options.length === 1 ? a.options[0] : null;
            const isBusy = a.options.some((o) => o.id === busy);
            const isLast = a.symbol === last;
            return (
              <li key={a.symbol}>
                <button className={`coin-row ${isBusy ? "is-busy" : ""}`} onClick={() => pickAsset(a)} disabled={busy !== null} aria-label={`${a.symbol}, ${one ? t("on {chainName}", { chainName: one.chainName }) : t("{n} networks", { n: a.options.length })}${isLast ? t(", used last time") : ""}`}>
                  <TokenGlyph symbol={a.symbol} size={36} />
                  <span className="grow">
                    <span className="coin-sym">
                      {a.symbol}
                      {isLast && <span className="tag">{t("Last used")}</span>}
                    </span>
                    <span className="coin-name">{a.name}</span>
                  </span>
                  <span className="coin-net">{one ? one.chainName : t("{n} networks", { n: a.options.length })}</span>
                  {isBusy ? <span className="btn-spinner dark" aria-label={t("Getting price")} /> : <Chevron />}
                </button>
              </li>
            );
          })}
          {rest > 0 && (
            <li>
              <button className="coin-row more-row" onClick={() => setSheet({ asset: null })} disabled={busy !== null}>
                <span className="more-icon">
                  <SearchIcon />
                </span>
                <span className="grow">
                  <span className="coin-sym">{t("More coins")}</span>
                  <span className="coin-name"><T k="{rest} more, or search" v={{ rest }} /></span>
                </span>
                <Chevron />
              </button>
            </li>
          )}
        </ul>
      </div>

      {sheet && <PickSheet session={session} api={api} assets={assets} start={sheet.asset} busy={busy} onClose={() => setSheet(null)} onChoose={choose} />}
    </section>
  );
}

/** A sheet over the page: every coin, then the networks for the one picked. */
function PickSheet({
  session,
  api,
  assets,
  start,
  busy,
  onClose,
  onChoose,
}: {
  session: SessionView;
  api: CheckoutApi;
  assets: Asset[];
  start: Asset | null;
  busy: string | null;
  onClose: () => void;
  onChoose: (o: PayOption) => void;
}) {
  const [asset, setAsset] = useState<Asset | null>(start);
  const box = useSheet<HTMLDivElement>(onClose);

  return (
    <div className="scrim" onClick={onClose}>
      <div className="coin-sheet" ref={box} role="dialog" aria-modal="true" aria-label={asset ? t("Choose a network for {symbol}", { symbol: asset.symbol }) : t("Choose a coin")} onClick={(e) => e.stopPropagation()}>
        {asset ? (
          <NetworkStep
            session={session}
            asset={asset}
            busy={busy}
            onBack={start ? null : () => setAsset(null)}
            onClose={onClose}
            onChoose={onChoose}
          />
        ) : (
          <CoinStep session={session} api={api} assets={assets} busy={busy} onClose={onClose} onAsset={(a) => (a.options.length === 1 ? onChoose(a.options[0] as PayOption) : setAsset(a))} onChoose={onChoose} />
        )}
      </div>
    </div>
  );
}

function CoinStep({
  session,
  api,
  assets,
  busy,
  onClose,
  onAsset,
  onChoose,
}: {
  session: SessionView;
  api: CheckoutApi;
  assets: Asset[];
  busy: string | null;
  onClose: () => void;
  onAsset: (a: Asset) => void;
  onChoose: (o: PayOption) => void;
}) {
  const notify = useToast();
  const [query, setQuery] = useState("");
  const [checking, setChecking] = useState(false);
  const [rejected, setRejected] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const q = query.trim();
  const walletAvailable = session.options.some((o) => o.modes.includes("wallet"));
  const isAddress = walletAvailable && /^0x[0-9a-fA-F]{40}$/.test(q);

  useEffect(() => input.current?.focus({ preventScroll: true }), []);

  const list = useMemo(() => {
    const needle = q.toLowerCase();
    if (!needle || isAddress) return assets;
    return assets.filter((a) => `${a.symbol} ${a.name} ${a.options.map((o) => o.chainName).join(" ")}`.toLowerCase().includes(needle));
  }, [assets, q, isAddress]);

  const checkCustom = async () => {
    setChecking(true);
    setRejected(null);
    const r = await api.checkToken("arbitrum", q);
    setChecking(false);
    if (r.ok) onChoose(r.option);
    else {
      setRejected(r.message);
      notify("warn", t("This token can't be used"), r.message);
    }
  };

  return (
    <>
      <div className="sheet-head">
        <h2 className="sheet-title">{t("Choose a coin")}</h2>
        <button className="icon-btn" onClick={onClose} aria-label={t("Close")}>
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
          placeholder={walletAvailable ? t("Search, or paste a token address") : t("Search coins")}
          aria-label={t("Search coins")}
          spellCheck={false}
          autoComplete="off"
        />
      </label>

      {isAddress ? (
        <div className="custom">
          <div className="custom-title">{t("Pay with this token")}</div>
          <div className="mono small muted break">{q}</div>
          <p className="small muted">{t("We'll check it has enough trading to price fairly and that it moves amounts exactly.")}</p>
          {rejected && <div className="notice warn">{rejected}</div>}
          <button className="btn btn-soft btn-block" onClick={checkCustom} disabled={checking}>
            {checking && <span className="btn-spinner dark" aria-hidden="true" />}
            {checking ? t("Checking this token...") : t("Check and get a price")}
          </button>
        </div>
      ) : (
        <ul className="token-list">
          {list.map((a) => {
            const one = a.options.length === 1 ? a.options[0] : null;
            const isBusy = a.options.some((o) => o.id === busy);
            return (
              <li key={a.symbol}>
                <button className={`token ${isBusy ? "is-busy" : ""}`} onClick={() => onAsset(a)} disabled={busy !== null}>
                  <TokenGlyph symbol={a.symbol} />
                  <span className="token-text">
                    <span className="token-symbol">{a.symbol}</span>
                    <span className="token-name">{a.name}</span>
                  </span>
                  <span className="net-count">{one ? one.chainName : t("{n} networks", { n: a.options.length })}</span>
                  {isBusy ? <span className="btn-spinner dark" aria-label={t("Getting price")} /> : <Chevron />}
                </button>
              </li>
            );
          })}
          {list.length === 0 && <li className="empty small muted"><T k={"Nothing matches \"{q}\". Try a name like USDC or Bitcoin."} v={{ q }} /></li>}
        </ul>
      )}
    </>
  );
}

function NetworkStep({
  session,
  asset,
  busy,
  onBack,
  onClose,
  onChoose,
}: {
  session: SessionView;
  asset: Asset;
  busy: string | null;
  onBack: (() => void) | null;
  onClose: () => void;
  onChoose: (o: PayOption) => void;
}) {
  const nets = new Map<string, Network>(session.networks.map((n) => [n.id, n]));
  // Cheapest and quickest first, so the obvious choice is at the top.
  const rows = asset.options
    .map((o) => ({ o, n: nets.get(o.chain) }))
    .sort((a, b) => FEE_RANK[a.n?.fee ?? "low"] - FEE_RANK[b.n?.fee ?? "low"] || (a.n?.etaSeconds ?? 0) - (b.n?.etaSeconds ?? 0));

  return (
    <>
      <div className="sheet-head">
        {onBack ? (
          <button className="icon-btn" onClick={onBack} aria-label={t("Back to coins")}>
            <BackIcon />
          </button>
        ) : null}
        <div className="sheet-head-text">
          <h2 className="sheet-title">{t("Choose a network")}</h2>
          <span className="sheet-sub"><T k="for {symbol}" v={{ symbol: <b>{asset.symbol}</b> }} /></span>
        </div>
        <button className="icon-btn" onClick={onClose} aria-label={t("Close")}>
          <CloseIcon />
        </button>
      </div>
      <p className="net-note"><T k="Must match the network you send {symbol} on." v={{ symbol: asset.symbol }} /></p>
      <ul className="net-list">
        {rows.map(({ o, n }, i) => (
          <li key={o.id}>
            <button
              className={`net-row ${busy === o.id ? "is-busy" : ""}`}
              onClick={() => onChoose(o)}
              disabled={busy !== null}
              aria-label={`${o.chainName}${n ? `, ${t(FEE_TEXT[n.fee]).toLowerCase()}, ${humanEta(n.etaSeconds)}` : ""}`}
            >
              <TokenGlyph symbol={asset.symbol} chain={o.chain} size={36} />
              <span className="grow">
                <span className="net-name">
                  {o.chainName}
                  {i === 0 && rows.length > 1 && <span className="tag safe">{t("Best choice")}</span>}
                </span>
                {n && <span className="net-meta">{capitalize(t("{time} to confirm", { time: humanEta(n.etaSeconds) }))}</span>}
              </span>
              {n && <span className={`fee fee-${n.fee}`}>{t(FEE_TEXT[n.fee])}</span>}
              {busy === o.id ? <span className="btn-spinner dark" aria-label={t("Getting price")} /> : <Chevron />}
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}
