/**
 * Paying from a wallet, one clear step at a time:
 *   choose wallet -> connect -> right network -> enough balance -> pay
 * Each check shows its state; the pay button is enabled only when all pass,
 * and says why when it isn't. Every failure offers a way forward.
 */
import { T, t } from "../i18n";
import { CHAINS } from "@recievr/core/catalog";
import { useCallback, useEffect, useRef, useState } from "react";
import type { QuoteView } from "../api";
import { useToast } from "../ui/feedback";
import { CheckIcon, Chevron, PayButton, type ButtonState } from "../ui/primitives";
import { hexChainId, lastWallet, readBalance, useInjectedWallets, useWalletConnection, walletErrorMessage, type Connection } from "../wallet/wallet";
import { displayPay } from "./Review";

/** Balance for display, rounded down so we never overstate it. */
function formatBalance(units: bigint, decimals: number): string {
  const base = 10n ** BigInt(decimals);
  const whole = units / base;
  const shown = Math.min(6, decimals);
  const frac = ((units % base) / 10n ** BigInt(decimals - shown)).toString().padStart(shown, "0").replace(/0+$/, "");
  return `${whole.toLocaleString("en-US")}${frac ? `.${frac}` : ""}`;
}

const shortAccount = (a: string) => `${a.slice(0, 6)}...${a.slice(-4)}`;

type Check = "pending" | "ok" | "fail";

export function WalletPanel({
  quote,
  disabled,
  stage,
  onPay,
  onUseAddress,
  onOtherToken,
}: {
  quote: QuoteView;
  disabled: boolean;
  stage: "idle" | "approving" | "sent";
  onPay: (conn: Connection) => void;
  onUseAddress: () => void;
  onOtherToken: () => void;
}) {
  const notify = useToast();
  const { wallets, searching } = useInjectedWallets();
  const { state, connect, disconnect } = useWalletConnection();
  const [switching, setSwitching] = useState(false);
  const [balance, setBalance] = useState<bigint | null>(null);
  const [balanceState, setBalanceState] = useState<Check>("pending");
  const last = lastWallet();
  const target = hexChainId(quote.option.chain);
  const networkName = CHAINS[quote.option.chain].name;
  const conn = state.status === "connected" ? state.conn : null;
  const onRightNetwork = conn ? conn.chainId === target : false;
  const currentNetwork = conn ? Object.values(CHAINS).find((c) => c.evmChainId !== undefined && `0x${c.evmChainId.toString(16)}` === conn.chainId)?.name : undefined;
  const need = BigInt(quote.payAmount);
  const pay = displayPay(quote);

  // A returning customer whose wallet already trusts this page skips the connect step.
  const tried = useRef(false);
  useEffect(() => {
    if (tried.current || state.status !== "idle") return;
    const known = wallets.find((w) => w.info.rdns === last);
    if (!known) return;
    tried.current = true;
    void connect(known, true);
  }, [wallets, last, state.status, connect]);

  const doConnect = async (w: (typeof wallets)[number]) => {
    const ok = await connect(w);
    if (ok) notify("success", t("{name} connected", { name: w.info.name }));
  };

  const refreshBalance = useCallback(async () => {
    if (!conn || !onRightNetwork) return;
    setBalanceState("pending");
    try {
      const b = await readBalance(conn.wallet.provider, conn.account, quote.option.address);
      setBalance(b);
      setBalanceState(b >= need ? "ok" : "fail");
    } catch {
      setBalance(null);
      setBalanceState("pending");
      notify("warn", t("Couldn't read your balance"), t("You can still pay; your wallet will check it."));
    }
  }, [conn, onRightNetwork, quote.option.address, need, notify]);

  useEffect(() => {
    void refreshBalance();
  }, [refreshBalance]);

  const switchNetwork = async () => {
    if (!conn) return;
    setSwitching(true);
    try {
      await conn.wallet.provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: target }] });
      notify("success", t("Switched to {networkName}", { networkName }));
    } catch (err) {
      notify("warn", t("Network not switched"), walletErrorMessage(err).message);
    } finally {
      setSwitching(false);
    }
  };

  /* ---------- not connected ---------- */
  if (!conn) {
    const connecting = state.status === "connecting" ? state.wallet.info.uuid : null;
    const sorted = wallets.slice().sort((a, b) => Number(b.info.rdns === last) - Number(a.info.rdns === last));
    return (
      <div className="wallet-panel">
        <div className="panel-title">{t("Choose your wallet")}</div>
        {state.status === "error" && (
          <div className="notice warn" role="alert">
            {state.message}
          </div>
        )}
        {sorted.length > 0 ? (
          <ul className="wallet-list">
            {sorted.map((w) => (
              <li key={w.info.uuid}>
                <button className="wallet-row" onClick={() => doConnect(w)} disabled={connecting !== null}>
                  {w.info.icon ? <img className="wallet-icon" src={w.info.icon} alt="" /> : <span className="wallet-icon blank" />}
                  <span className="wallet-name">{w.info.name}</span>
                  {w.info.rdns === last && <span className="tag">{t("Last used")}</span>}
                  {connecting === w.info.uuid ? (
                    <span className="wallet-wait"><T k="{spinner} Check your wallet" v={{ spinner: <span className="btn-spinner dark" aria-hidden="true" /> }} /></span>
                  ) : (
                    <Chevron />
                  )}
                </button>
              </li>
            ))}
          </ul>
        ) : searching ? (
          <div className="sk sk-row" aria-label={t("Looking for wallets")} />
        ) : (
          <div className="empty-wallet">
            <b>{t("No wallet found in this browser")}</b>
            <p className="small muted">{t("Install a wallet extension, or open this page in your wallet app's browser. You can also pay from any wallet or exchange by sending to an address.")}</p>
            <button className="btn btn-soft btn-block" onClick={onUseAddress}>{t("Send to an address instead")}</button>
          </div>
        )}
        <p className="small muted">{t("Connecting only shares your address. Nothing moves until you approve the payment in your wallet.")}</p>
      </div>
    );
  }

  /* ---------- connected ---------- */
  const networkCheck: Check = onRightNetwork ? "ok" : "fail";
  const balanceCheck: Check = onRightNetwork ? balanceState : "pending";
  const ready = networkCheck === "ok" && balanceCheck === "ok";
  const btnState: ButtonState = stage === "sent" ? "done" : stage === "approving" ? "busy" : "idle";
  const why = !onRightNetwork ? t("Switch to {networkName} to continue", { networkName }) : balanceCheck === "pending" ? t("Checking your balance...") : balanceCheck === "fail" ? t("Not enough {symbol}", { symbol: quote.option.symbol }) : null;

  return (
    <div className="wallet-panel">
      <div className="account-row">
        {conn.wallet.info.icon ? <img className="wallet-icon" src={conn.wallet.info.icon} alt="" /> : <span className="wallet-icon blank" />}
        <div className="account-text">
          <div className="wallet-name">{conn.wallet.info.name}</div>
          <div className="mono small muted">{shortAccount(conn.account)}</div>
        </div>
        <button className="link-btn" onClick={disconnect} disabled={stage !== "idle"}>{t("Change")}</button>
      </div>

      <ul className="checks">
        <li className={networkCheck}>
          <CheckDot state={networkCheck} />
          <span className="check-text">{onRightNetwork ? t("On {networkName}", { networkName }) : t("Your wallet is on {network}", { network: currentNetwork ?? t("another network") })}</span>
          {!onRightNetwork && (
            <button className="btn btn-soft check-btn" onClick={switchNetwork} disabled={switching}>
              {switching && <span className="btn-spinner dark" aria-hidden="true" />}
              {switching ? t("Check your wallet") : t("Switch to {networkName}", { networkName })}
            </button>
          )}
        </li>
        <li className={balanceCheck}>
          <CheckDot state={balanceCheck} />
          <span className="check-text">
            {!onRightNetwork
              ? t("Balance checked after switching")
              : balanceCheck === "pending"
                ? t("Checking your balance...")
                : t("You have {amount} {symbol}", { amount: formatBalance(balance ?? 0n, quote.option.decimals), symbol: quote.option.symbol })}
          </span>
        </li>
      </ul>

      {balanceCheck === "fail" && (
        <div className="notice warn"><T k="This payment needs {pay} {symbol}{fee}. {token} or {wallet}." v={{ pay, symbol: quote.option.symbol, fee: quote.option.address === "native" ? t(" plus a small network fee") : "", token: <button className="inline-link" onClick={onOtherToken}>{t("Pay with another token")}</button>, wallet: <button className="inline-link" onClick={onUseAddress}>{t("send from another wallet")}</button> }} /></div>
      )}

      <div className="dock">
        <PayButton onClick={() => onPay(conn)} state={btnState} busyLabel={t("Approve in {name}...", { name: conn.wallet.info.name })} doneLabel={t("Sent")} disabled={disabled || !ready}>{t("Confirm and pay")}</PayButton>
        {why && stage === "idle" && <p className="why">{why}</p>}
      </div>
    </div>
  );
}

function CheckDot({ state }: { state: Check }) {
  return (
    <span className={`check-dot ${state}`} aria-hidden="true">
      {state === "ok" ? <CheckIcon size={12} /> : state === "fail" ? "!" : <span className="btn-spinner dark sm" />}
    </span>
  );
}
