/**
 * Browser wallets, through the open standards every modern wallet speaks:
 *   EIP-6963  discovery: each installed wallet announces itself (name, icon)
 *   EIP-1193  requests: accounts, network, balance, send
 *
 * Nothing here can move funds on its own: every send is shown to the
 * customer in their wallet, with the exact amount, before it happens.
 */
import { t } from "../i18n";
import { CHAINS, NATIVE, type ChainId } from "@recievr/core/catalog";
import { useCallback, useEffect, useRef, useState } from "react";

export type Eip1193Provider = {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
};

export type WalletInfo = { uuid: string; name: string; icon: string; rdns: string };
export type DiscoveredWallet = { info: WalletInfo; provider: Eip1193Provider };

/** Errors a wallet returns, in words a customer understands. */
export function walletErrorMessage(err: unknown): { rejected: boolean; message: string } {
  const code = (err as { code?: number })?.code;
  if (code === 4001) return { rejected: true, message: t("You closed the request in your wallet. Nothing was sent.") };
  if (code === 4902) return { rejected: false, message: t("Your wallet doesn't have this network yet. Add it in your wallet, then try again.") };
  if (code === -32002) return { rejected: false, message: t("Your wallet already has a request open. Check your wallet.") };
  return { rejected: false, message: t("Your wallet didn't respond. Open it and try again.") };
}

const LAST_WALLET = "recievr:last-wallet";
export function rememberWallet(rdns: string) {
  try {
    localStorage.setItem(LAST_WALLET, rdns);
  } catch {
    /* storage unavailable */
  }
}
export function lastWallet(): string | null {
  try {
    return localStorage.getItem(LAST_WALLET);
  } catch {
    return null;
  }
}

/** Wallets installed in this browser. Updates as late ones announce themselves. */
export function useInjectedWallets(): { wallets: DiscoveredWallet[]; searching: boolean } {
  const [wallets, setWallets] = useState<DiscoveredWallet[]>([]);
  const [searching, setSearching] = useState(true);
  useEffect(() => {
    const onAnnounce = (e: Event) => {
      const d = (e as CustomEvent<DiscoveredWallet>).detail;
      if (!d?.info?.uuid || typeof d.provider?.request !== "function") return;
      // Icons must be inline images; anything else is dropped.
      const icon = /^data:image\/(svg\+xml|png|webp|jpeg)[;,]/.test(d.info.icon) ? d.info.icon : "";
      const info = { uuid: String(d.info.uuid), name: String(d.info.name).slice(0, 40), icon, rdns: String(d.info.rdns ?? "") };
      setWallets((prev) => (prev.some((w) => w.info.uuid === info.uuid) ? prev : [...prev, { info, provider: d.provider }]));
    };
    window.addEventListener("eip6963:announceProvider", onAnnounce);
    window.dispatchEvent(new Event("eip6963:requestProvider"));
    const t = setTimeout(() => setSearching(false), 600);
    return () => {
      window.removeEventListener("eip6963:announceProvider", onAnnounce);
      clearTimeout(t);
    };
  }, []);
  return { wallets, searching };
}

export const hexChainId = (chain: ChainId): string => `0x${(CHAINS[chain].evmChainId as number).toString(16)}`;

/** Balance of a token (or the native coin) for an account, in base units. */
export async function readBalance(provider: Eip1193Provider, account: string, token: string): Promise<bigint> {
  if (token === NATIVE) return BigInt((await provider.request({ method: "eth_getBalance", params: [account, "latest"] })) as string);
  const data = `0x70a08231${account.slice(2).toLowerCase().padStart(64, "0")}`; // balanceOf(address)
  const out = (await provider.request({ method: "eth_call", params: [{ to: token, data }, "latest"] })) as string;
  return out && out !== "0x" ? BigInt(out) : 0n;
}

export type Connection = { wallet: DiscoveredWallet; account: string; chainId: string };

export type WalletState =
  | { status: "idle" }
  | { status: "connecting"; wallet: DiscoveredWallet }
  | { status: "connected"; conn: Connection }
  | { status: "error"; wallet: DiscoveredWallet; message: string };

/** Connection state for one wallet, following account and network changes made in the wallet. */
export function useWalletConnection() {
  const [state, setState] = useState<WalletState>({ status: "idle" });
  const cleanup = useRef<(() => void) | null>(null);

  /**
   * `silent` reconnects a wallet the customer already approved for this page
   * (eth_accounts shows no prompt). If it has no account for us, nothing happens.
   */
  const connect = useCallback(async (wallet: DiscoveredWallet, silent = false) => {
    cleanup.current?.();
    if (!silent) setState({ status: "connecting", wallet });
    try {
      const accounts = (await wallet.provider.request({ method: silent ? "eth_accounts" : "eth_requestAccounts" })) as string[];
      if (silent && !accounts?.[0]) return false;
      const chainId = (await wallet.provider.request({ method: "eth_chainId" })) as string;
      if (!accounts?.[0]) throw Object.assign(new Error("no account"), { code: 4001 });
      rememberWallet(wallet.info.rdns);
      setState({ status: "connected", conn: { wallet, account: accounts[0], chainId: chainId.toLowerCase() } });
      const onAccounts = (...args: unknown[]) => {
        const a = args[0] as string[];
        setState((s) => (s.status !== "connected" ? s : a?.[0] ? { status: "connected", conn: { ...s.conn, account: a[0] } } : { status: "idle" }));
      };
      const onChain = (...args: unknown[]) => {
        const id = String(args[0]).toLowerCase();
        setState((s) => (s.status === "connected" ? { status: "connected", conn: { ...s.conn, chainId: id } } : s));
      };
      wallet.provider.on?.("accountsChanged", onAccounts);
      wallet.provider.on?.("chainChanged", onChain);
      cleanup.current = () => {
        wallet.provider.removeListener?.("accountsChanged", onAccounts);
        wallet.provider.removeListener?.("chainChanged", onChain);
      };
      return true;
    } catch (err) {
      if (!silent) setState({ status: "error", wallet, message: walletErrorMessage(err).message });
      return false;
    }
  }, []);

  const disconnect = useCallback(() => {
    cleanup.current?.();
    cleanup.current = null;
    setState({ status: "idle" });
  }, []);

  useEffect(() => () => cleanup.current?.(), []);
  return { state, connect, disconnect, setState };
}

/** The wallet that paid, asked for again later: the one last used here, on the account that has the payment. */
export async function findAccount(wallets: DiscoveredWallet[], account: string): Promise<{ provider: Eip1193Provider; account: string } | null> {
  const last = lastWallet();
  const w = wallets.find((x) => x.info.rdns === last) ?? wallets[0];
  if (!w) return null;
  const all = (await w.provider.request({ method: "eth_requestAccounts" })) as string[];
  const mine = all.find((a) => a.toLowerCase() === account.toLowerCase()) ?? all[0];
  return mine ? { provider: w.provider, account: mine } : null;
}
