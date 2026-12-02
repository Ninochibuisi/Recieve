import { formatUnits, formatUsd } from "@covanto/core/amounts";
import { useEffect, useRef, useState } from "react";
import type { QuoteView, SessionView } from "../api";
import { useToast } from "../ui/feedback";
import { Qr } from "../ui/Qr";
import { CHAINS } from "@covanto/core/catalog";
import { CopyField, PasteCheck } from "../ui/clipboard";
import { AddressBlock, CountdownRing, mmss, useNow } from "../ui/primitives";
import type { Connection } from "../wallet/wallet";
import { WalletPanel } from "./WalletPanel";
import { Route } from "../ui/route";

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
  onUseAddress,
  onOtherToken,
}: {
  session: SessionView;
  quote: QuoteView;
  walletStage: "idle" | "approving" | "sent";
  onPay: (conn: Connection) => void;
  onRequote: () => Promise<void>;
  onUseAddress: () => void;
  onOtherToken: () => void;
}) {
  const notify = useToast();
  const now = useNow();
  const total = useRef(Math.max(1, Math.round((quote.expiresAt - Date.now()) / 1000)));
  const left = Math.max(0, Math.ceil((quote.expiresAt - now) / 1000));
  const pay = displayPay(quote);
  const exact = exactPay(quote);
  const [refreshing, setRefreshing] = useState(false);
  const [addressCopied, setAddressCopied] = useState(false);
  const walletBusy = walletStage !== "idle";

  // A price hold that runs out refreshes itself, unless the customer is mid-approval.
  useEffect(() => {
    if (left > 0 || refreshing || walletBusy) return;
    setRefreshing(true);
    onRequote().finally(() => setRefreshing(false));
  }, [left, refreshing, walletBusy, onRequote]);

  useEffect(() => {
    total.current = Math.max(1, Math.round((quote.expiresAt - Date.now()) / 1000));
  }, [quote.expiresAt]);

  useEffect(() => {
    if (left === 10 && !walletBusy) notify("warn", "Price refreshes in 10 seconds", "Nothing to do. We'll get you a fresh one.");
  }, [left, walletBusy, notify]);

  const ends = routeEnds(session, quote);
  const evm = CHAINS[quote.option.chain].family === "evm";

  return (
    <>
    <aside className="pane summary">
      <div className={refreshing ? "is-refreshing" : ""}>
        <Route
          phase="preview"
          {...ends}
          note={
            quote.direct ? (
              <span>Paid as is, no conversion</span>
            ) : (
              <span>
                Converted at <b className="num">{rateLine(quote)}</b>
              </span>
            )
          }
        />
      </div>

      <dl className="facts">
        {quote.bufferBps > 0 && (
          <div>
            <dt>Price buffer</dt>
            <dd>{quote.mode === "wallet" ? `${quote.bufferBps / 100}%, the unused part comes back` : `${quote.bufferBps / 100}% included`}</dd>
          </div>
        )}
        <div>
          <dt>Network fee</dt>
          <dd>{quote.mode === "wallet" ? "Shown in your wallet" : "Paid when you send"}</dd>
        </div>
        <div>
          <dt>Price held</dt>
          <dd className={`hold ${left <= 10 ? "low" : ""}`}>
            <CountdownRing total={total.current} left={left} />
            {refreshing ? "Refreshing..." : <span className="num">{mmss(left)}</span>}
          </dd>
        </div>
      </dl>
    </aside>

    <section className="pane main">
      {quote.mode === "deposit" && quote.depositAddress && (
        <div className="deposit">
          <div className="qr-card">
            <Qr text={quote.uri ?? quote.depositAddress} />
            <div className="qr-caption">
              <span className="tag safe">Safest way</span>
              <b>Scan with your wallet app</b>
              <span className="small muted">{quote.uri ? "The address and exact amount fill in for you. Nothing to copy." : "Fills in the address. Then copy the amount below."}</span>
            </div>
          </div>

          <div className="or">or copy the details</div>

          <CopyField
            step={1}
            label="Address"
            kind="address"
            badge={`${quote.option.chainName} network`}
            value={quote.depositAddress}
            display={<AddressBlock address={quote.depositAddress} />}
            onCopied={() => setAddressCopied(true)}
            footer={addressCopied ? <PasteCheck expected={quote.depositAddress} caseInsensitive={evm} /> : null}
          />
          <CopyField
            step={2}
            label="Exact amount"
            kind="amount"
            badge={quote.option.symbol}
            value={exact}
            display={
              <>
                {exact} <span className="unit">{quote.option.symbol}</span>
              </>
            }
            footer={<p className="hint">Sending from an exchange? Most take a withdrawal fee out of the amount. Add the fee on top so the full {pay} {quote.option.symbol} arrives.</p>}
          />
          <div className="copy-field">
            <div className="copy-head">
              <span className="step-dot">3</span>
              <span className="copy-label">Send on the {quote.option.chainName} network</span>
            </div>
            <div className="caution small">
              Only <b>{quote.option.symbol}</b> on <b>{quote.option.chainName}</b>. The same coin sent on another network, or any other coin, can't be recovered.
            </div>
          </div>

          <div className="watching small">
            <span className="pulse" aria-hidden="true" /> Watching {quote.option.chainName} for your payment. This page updates by itself.
          </div>
        </div>
      )}

      {quote.mode === "wallet" && (
        <WalletPanel quote={quote} disabled={refreshing || left === 0} stage={walletStage} onPay={onPay} onUseAddress={onUseAddress} onOtherToken={onOtherToken} />
      )}
    </section>
    </>
  );
}
