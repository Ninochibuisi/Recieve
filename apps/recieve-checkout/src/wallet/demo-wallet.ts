/**
 * A pretend browser wallet for the demo, announced through the same EIP-6963
 * event a real wallet uses, so the checkout's wallet flow runs unchanged.
 * Never loaded outside the demo. Holds no keys and signs nothing.
 *
 * Balances: plenty of the common coins, none of the rest, so the "not enough
 * balance" path can be seen too. Add `?demo-reject` to the URL to have it
 * decline the next request, as a customer closing the wallet would.
 */
import { CHAINS, NATIVE, VERIFIED_TOKENS, type ChainId } from "@recieve/core/catalog";

const ACCOUNT = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const WHOLE: Record<string, number> = { ETH: 0.75, USDC: 2500, USDT: 2500, DAI: 400, BNB: 3, POL: 900, AVAX: 30, WETH: 0.4, LINK: 25, ARB: 300 };

const ICON =
  "data:image/svg+xml;base64," +
  btoa(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="9" fill="#16181d"/><path d="M9 11h12a3 3 0 0 1 3 3v6a3 3 0 0 1-3 3H11a3 3 0 0 1-3-3v-8" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round"/><circle cx="20" cy="17" r="1.6" fill="#fff"/></svg>',
  );

export function installDemoWallet() {
  let chainId = "0x1";
  const listeners = new Map<string, Set<(...a: unknown[]) => void>>();
  const emit = (ev: string, ...a: unknown[]) => listeners.get(ev)?.forEach((l) => l(...a));
  const chainOf = (hex: string): ChainId | undefined => (Object.keys(CHAINS) as ChainId[]).find((c) => CHAINS[c].evmChainId === parseInt(hex, 16));
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const maybeReject = () => {
    if (new URLSearchParams(location.search).has("demo-reject")) throw Object.assign(new Error("User rejected the request."), { code: 4001 });
  };
  const units = (symbol: string, decimals: number) => {
    const w = WHOLE[symbol] ?? 0;
    return (BigInt(Math.round(w * 1e6)) * 10n ** BigInt(decimals)) / 1_000_000n;
  };

  const provider = {
    async request({ method, params = [] }: { method: string; params?: unknown[] }): Promise<unknown> {
      switch (method) {
        case "eth_requestAccounts":
          await wait(650); // the wallet's connect prompt
          maybeReject();
          return [ACCOUNT];
        case "eth_accounts":
          return [ACCOUNT];
        case "eth_chainId":
          return chainId;
        case "wallet_switchEthereumChain": {
          await wait(500);
          maybeReject();
          const next = (params[0] as { chainId: string }).chainId.toLowerCase();
          if (!chainOf(next)) throw Object.assign(new Error("Unrecognized chain"), { code: 4902 });
          chainId = next;
          emit("chainChanged", chainId);
          return null;
        }
        case "eth_getBalance": {
          const c = chainOf(chainId);
          return "0x" + (c ? units(CHAINS[c].nativeSymbol, 18) : 0n).toString(16);
        }
        case "eth_call": {
          const to = String((params[0] as { to: string }).to).toLowerCase();
          const c = chainOf(chainId);
          const tok = VERIFIED_TOKENS.find((t) => t.chain === c && t.address !== NATIVE && t.address.toLowerCase() === to);
          return "0x" + (tok ? units(tok.symbol, tok.decimals) : 0n).toString(16).padStart(64, "0");
        }
        case "eth_sendTransaction":
          await wait(1_300); // the customer reading and approving
          maybeReject();
          return "0x7d3f9a1c4be2058e6a1f0c9d2b7e4a8f3c5d1e9b0a2f4c6e8d0b1a3c5e7f9a1b";
        default:
          throw Object.assign(new Error(`demo wallet: ${method} not supported`), { code: 4200 });
      }
    },
    on(ev: string, l: (...a: unknown[]) => void) {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev)!.add(l);
    },
    removeListener(ev: string, l: (...a: unknown[]) => void) {
      listeners.get(ev)?.delete(l);
    },
  };

  const detail = Object.freeze({ info: { uuid: "6b2c1f4e-demo-4d7a-9c1e-recieve0001", name: "Demo wallet", icon: ICON, rdns: "com.recieve.demo" }, provider });
  const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail }));
  window.addEventListener("eip6963:requestProvider", announce);
  announce();
}
