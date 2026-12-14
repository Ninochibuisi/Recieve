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
import { Breakdown, ToPill } from "../ui/sheet";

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
    to: { initial: session.merchantName.slice(0, 1), label: `${session.merchantName} receives`, amount: formatUsd(session.amountCents), detail: `in ${session.settlement.symbol} on ${session.settlement.chainName}` },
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
  onPay: (conn: Connection) => void;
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
  const other: Mode = deposit ? "wallet" : "deposit";

  // A price hold that runs out refreshes itself, unless the customer is mid-approval.
  useEffect(() => {
    if (left > 0 || refreshing || walletBusy) return;
    setRefreshing(true);
    onRequote().finally(() => setRefreshing(false));
  }, [left, refreshing, walletBusy, onRequote]);

  useEffect(() => {
    total.current = Math.max(1, Math.round((quote.expiresAt - Date.now()) / 1000));
  }, [quote.expiresAt]);

  const evm = CHAINS[quote.option.chain].family === "evm";
  const addressLeft = quote.addressExpiresAt ? Math.max(0, Math.ceil((quote.addressExpiresAt - now) / 1000)) : null;
  const addressExpired = addressLeft === 0;

  return (
    <section className="flow">
      <div className={`hero ${refreshing ? "is-refreshing" : ""}`}>
        <div className="hero-label">You're sending</div>
        <div className={`hero-amount num ${pay.length > 11 ? "longer" : pay.length > 8 ? "long" : ""}`}>
          {pay} <span className="hero-unit">{quote.option.symbol}</span>
        </div>
        <div className="hero-sub">on {quote.option.chainName}</div>
        <ToPill session={session} />
      </div>

      <Breakdown
        rows={[
          { label: `${session.merchantName} receives`, value: <span className="num">{formatUsd(session.amountCents)}</span> },
          // A dollar stablecoin at face value needs no rate line.
          !quote.direct && !(quote.option.stable && quote.unitPriceMicroUsd === "1000000") && { label: "Rate", value: <span className="num">{rateLine(quote)}</span> },
          { label: "Network fee", value: deposit ? "Paid when you send" : "Shown in your wallet" },
          {
            label: "Price held",
            tone: left <= 10 ? "low" : undefined,
            value: (
              <span className="hold">
                <CountdownRing total={total.current} left={left} />
                {refreshing ? "Refreshing..." : <span className="num">{mmss(left)}</span>}
              </span>
            ),
          },
          { label: "Total", strong: true, value: <span className="num">{pay} {quote.option.symbol}</span> },
        ]}
      />

      {quote.bufferBps > 0 && (
        <p className="fine">
          {deposit ? `Includes a ${quote.bufferBps / 100}% buffer for price moves.` : `Includes a ${quote.bufferBps / 100}% buffer for price moves; any unused part comes back to you.`}
        </p>
      )}

      {deposit && quote.depositAddress && addressExpired && (
        <div className="sheet-card expired-card" role="alert">
          <b>This address has expired</b>
          <p>Don't send anything to it. Go back and start again for a new one. If you already sent your payment, it is still matched to your order.</p>
        </div>
      )}

      {deposit && quote.depositAddress && !addressExpired && (
        <>
          <div className="sheet-card send-card">
            <div className="qr-wrap">
              <Qr text={quote.uri ?? quote.depositAddress} />
            </div>
            <p className="qr-hint">
              <b>Scan with your wallet app.</b> {quote.uri ? "The address and amount fill in for you." : "Or copy the details below."}
            </p>
            <CopyField
              label="Address"
              kind="address"
              badge={quote.option.chainName}
              value={quote.depositAddress}
              display={<AddressBlock address={quote.depositAddress} />}
              onCopied={() => setAddressCopied(true)}
              footer={addressCopied ? <PasteCheck expected={quote.depositAddress} caseInsensitive={evm} /> : null}
            />
            <CopyField
              label="Exact amount"
              kind="amount"
              badge={quote.option.symbol}
              value={exact}
              display={
                <>
                  {exact} <span className="unit">{quote.option.symbol}</span>
                </>
              }
              footer={<p className="hint">From an exchange? Add its withdrawal fee on top so the full amount arrives.</p>}
            />
            {addressLeft !== null && (
              <p className="single-use">
                <LockIcon /> For this payment only. Expires in <b className="num">{mmss(addressLeft)}</b>, then it can't be used again.
              </p>
            )}
            <p className="caution small">
              Send only <b>{quote.option.symbol}</b> on <b>{quote.option.chainName}</b>. Anything else can't be recovered.
            </p>
          </div>
          <Listening chainName={quote.option.chainName} since={shownAt} />
          <ReportLink onReport={onReport} label="Already sent it and nothing's happening? Tell us" />
        </>
      )}

      {!deposit && <WalletPanel quote={quote} disabled={refreshing || left === 0} stage={walletStage} onPay={onPay} onUseAddress={() => onSwitch("deposit")} onOtherToken={onOtherToken} />}

      {quote.option.modes.includes(other) && !walletBusy && (
        <button className="link-btn switch" onClick={() => onSwitch(other)}>
          {deposit ? "Pay from a browser wallet instead" : "Send to an address instead"}
        </button>
      )}
    </section>
  );
}
