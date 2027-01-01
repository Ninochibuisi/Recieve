import { T, t } from "../i18n";
import { formatUnits, formatUsd } from "@recievr/core/amounts";
import { useEffect, useRef, useState } from "react";
import type { Mode, QuoteView, SessionView } from "../api";
import { Qr } from "../ui/Qr";
import { CHAINS } from "@recievr/core/catalog";
import { CopyField, PasteCheck } from "../ui/clipboard";
import { AddressBlock, CountdownRing, LockIcon, ReportLink, mmss, useNow } from "../ui/primitives";
import type { Connection } from "../wallet/wallet";
import { WalletPanel } from "./WalletPanel";
import { Listening } from "../ui/orb";
import { ProtectChoice, goodEmail, type Protect } from "../ui/protect";
import { Breakdown, PayCard, ToPill } from "../ui/sheet";

/**
 * Exact amount to send, as plain digits: what goes on the clipboard and into
 * a wallet. Stablecoins always show cents ("129.00"); other tokens up to 8
 * places, rounded up so the customer never sends too little.
 */
export function exactPay(q: QuoteView): string {
  const s = formatUnits(BigInt(q.payAmount), q.option.decimals, q.option.stable ? 2 : 8);
  if (!q.option.stable) return s;
  const [whole, frac = ""] = s.split(".");
  return `${whole}.${frac.padEnd(2, "0")}`;
}

/** The same amount for reading, with thousands grouped ("12,964,500"). */
export function displayPay(q: QuoteView): string {
  const [whole = "0", frac] = exactPay(q).split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return frac !== undefined ? `${grouped}.${frac}` : grouped;
}

export function rateLine(q: QuoteView): string {
  const usd = Number(q.unitPriceMicroUsd) / 1e6;
  const shown = usd >= 1 ? usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : usd.toPrecision(3);
  return `1 ${q.option.symbol} = $${shown}`;
}

/** The route's two ends, shared by review, progress and receipt. */
export function routeEnds(session: SessionView, quote: QuoteView) {
  return {
    from: { symbol: quote.option.symbol, chain: quote.option.chain, amount: displayPay(quote), network: quote.option.chainName },
    to: { initial: session.merchantName.slice(0, 1), label: t("{merchantName} receives", { merchantName: session.merchantName }), amount: formatUsd(session.amountCents), detail: t("in {symbol} on {chainName}", { symbol: session.settlement.symbol, chainName: session.settlement.chainName }) },
  };
}

export function Review({
  session,
  quote,
  walletStage,
  onPay,
  onRequote,
  onSwitch,
  onOtherToken,
  onReport,
}: {
  session: SessionView;
  quote: QuoteView;
  walletStage: "idle" | "approving" | "sent";
  /** `email` is set when the money should wait until the order arrives. */
  onPay: (conn: Connection, email?: string) => void;
  onRequote: () => Promise<void>;
  onSwitch: (mode: Mode) => void;
  onOtherToken: () => void;
  onReport: () => void;
}) {
  const now = useNow();
  const [shownAt] = useState(() => Date.now());
  const total = useRef(Math.max(1, Math.round((quote.expiresAt - Date.now()) / 1000)));
  const left = Math.max(0, Math.ceil((quote.expiresAt - now) / 1000));
  const pay = displayPay(quote);
  const exact = exactPay(quote);
  const [refreshing, setRefreshing] = useState(false);
  const [addressCopied, setAddressCopied] = useState(false);
  const walletBusy = walletStage !== "idle";
  const deposit = quote.mode === "deposit";
  // Only from their own wallet, in the coin the shop is paid in: anything else couldn't be given back.
  const offer = !deposit && session.protect?.offer?.option === quote.option.id ? session.protect.offer : null;
  const [protect, setProtect] = useState<Protect>({ on: false, email: "" });
  const waits = !!offer && protect.on;
  const other: Mode = deposit ? "wallet" : "deposit";

  // A price hold that runs out refreshes itself, unless the customer is mid-approval. When it can't (no connection),
  // it waits before trying again instead of asking without end.
  const triedAt = useRef(0);
  useEffect(() => {
    if (left > 0 || refreshing || walletBusy || Date.now() - triedAt.current < 15_000) return;
    triedAt.current = Date.now();
    setRefreshing(true);
    onRequote().finally(() => setRefreshing(false));
  }, [left, now, refreshing, walletBusy, onRequote]);

  useEffect(() => {
    total.current = Math.max(1, Math.round((quote.expiresAt - Date.now()) / 1000));
  }, [quote.expiresAt]);

  // Someone holding the phone they'd pay with can't scan its own screen.
  const [onPhone] = useState(() => window.matchMedia?.("(hover: none) and (pointer: coarse)").matches ?? false);
  const evm = CHAINS[quote.option.chain].family === "evm";
  const addressLeft = quote.addressExpiresAt ? Math.max(0, Math.ceil((quote.addressExpiresAt - now) / 1000)) : null;
  const addressExpired = addressLeft === 0;

  return (
    <section className="flow">
      <PayCard session={session} className={refreshing ? "is-refreshing" : ""}>
        <div className="hero-label">{t("You're sending")}</div>
        <div className={`hero-amount num ${pay.length > 11 ? "longer" : pay.length > 8 ? "long" : ""}`}>
          {pay} <span className="hero-unit">{quote.option.symbol}</span>
        </div>
        <div className="hero-sub"><T k="on {chainName}" v={{ chainName: quote.option.chainName }} /></div>
        <ToPill session={session} />
      </PayCard>

      <Breakdown
        rows={[
          { label: t("{merchantName} receives", { merchantName: session.merchantName }), value: <span className="num">{formatUsd(session.amountCents)}</span> },
          // A dollar stablecoin at face value needs no rate line.
          !quote.direct && !(quote.option.stable && quote.unitPriceMicroUsd === "1000000") && { label: t("Rate"), value: <span className="num">{rateLine(quote)}</span> },
          { label: t("Network fee"), value: deposit ? t("Paid when you send") : t("Shown in your wallet") },
          {
            label: t("Price held"),
            tone: left <= 10 ? "low" : undefined,
            value: (
              <span className="hold">
                <CountdownRing total={total.current} left={left} />
                {refreshing ? t("Refreshing...") : <span className="num">{mmss(left)}</span>}
              </span>
            ),
          },
          { label: t("Total"), strong: true, value: <span className="num">{pay} {quote.option.symbol}</span> },
        ]}
      />

      {quote.bufferBps > 0 && (
        <p className="fine">
          {deposit ? t("Includes a {bufferBps}% buffer for price moves.", { bufferBps: quote.bufferBps / 100 }) : t("Includes a {bufferBps}% buffer for price moves; any unused part comes back to you.", { bufferBps: quote.bufferBps / 100 })}
        </p>
      )}

      {deposit && quote.depositAddress && addressExpired && (
        <div className="sheet-card expired-card" role="alert">
          <b>{t("This address has expired")}</b>
          <p>{t("Don't send anything to it. Go back and start again for a new one. If you already sent your payment, it is still matched to your order.")}</p>
        </div>
      )}

      {deposit && quote.depositAddress && !addressExpired && (
        <>
          <div className="sheet-card send-card">
            {quote.uri && onPhone ? (
              <div className="open-wallet">
                <a className="btn btn-black btn-lg btn-block" href={quote.uri}>{t("Open my wallet app")}</a>
                <p className="hint">{t("Nothing opened? Copy the details below.")}</p>
              </div>
            ) : null}
            <div className="qr-wrap">
              <Qr text={quote.uri ?? quote.depositAddress} />
            </div>
            <p className="qr-hint">
              <b>{t("Scan with your wallet app.")}</b> {quote.uri ? t("The address and amount fill in for you.") : t("Or copy the details below.")}
            </p>
            <CopyField
              label={t("Address")}
              kind="address"
              badge={quote.option.chainName}
              value={quote.depositAddress}
              display={<AddressBlock address={quote.depositAddress} />}
              onCopied={() => setAddressCopied(true)}
              footer={addressCopied ? <PasteCheck expected={quote.depositAddress} caseInsensitive={evm} /> : null}
            />
            <CopyField
              label={t("Exact amount")}
              kind="amount"
              badge={quote.option.symbol}
              value={exact}
              display={
                <>
                  {exact} <span className="unit">{quote.option.symbol}</span>
                </>
              }
              footer={<p className="hint">{t("From an exchange? Add its fee on top.")}</p>}
            />
            {addressLeft !== null && (
              <p className="single-use"><T k="{lock} For this payment only. Ends in {time}." v={{ lock: <LockIcon />, time: <b className="num">{mmss(addressLeft)}</b> }} /></p>
            )}
            <p className="caution small"><T k="Send only {symbol} on {chainName}. Anything else can't be recovered." v={{ symbol: <b>{quote.option.symbol}</b>, chainName: <b>{quote.option.chainName}</b> }} /></p>
          </div>
          <Listening chainName={quote.option.chainName} since={shownAt} />
          <ReportLink onReport={onReport} label={t("Already sent it and nothing's happening? Tell us")} />
        </>
      )}

      {offer ? <ProtectChoice session={session} offer={offer} value={protect} onChange={setProtect} disabled={walletBusy} /> : null}
      {!deposit && <WalletPanel quote={quote} disabled={refreshing || left === 0 || (waits && !goodEmail(protect.email))} stage={walletStage} onPay={(c) => onPay(c, waits ? protect.email.trim() : undefined)} onUseAddress={() => onSwitch("deposit")} onOtherToken={onOtherToken} />}

      {quote.option.modes.includes(other) && !walletBusy && (
        <button className="link-btn switch" onClick={() => onSwitch(other)}>
          {deposit ? t("Pay from a browser wallet instead") : t("Send to an address instead")}
        </button>
      )}
    </section>
  );
}
