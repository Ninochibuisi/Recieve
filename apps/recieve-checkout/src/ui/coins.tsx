/**
 * Coin marks, drawn inline. Nothing is fetched from another site: an image
 * host that changed or went down could swap a logo on a payment page.
 */
import type { ReactNode } from "react";

const W = "#fff";

const MARKS: Record<string, ReactNode> = {
  USDC: (
    <>
      <circle cx="16" cy="16" r="16" fill="#2775CA" />
      <path d="M12.2 7.6a9 9 0 0 0 0 16.8M19.8 7.6a9 9 0 0 1 0 16.8" fill="none" stroke={W} strokeWidth="1.7" strokeLinecap="round" />
      <path
        d="M18.6 13.5c0-1.5-1.1-2.2-2.6-2.2s-2.6.8-2.6 2c0 1.4 1.2 1.8 2.6 2.1 1.5.3 2.8.8 2.8 2.3 0 1.3-1.2 2.2-2.8 2.2s-2.8-.8-2.8-2.3M16 9.6v1.7M16 20.4v2"
        fill="none"
        stroke={W}
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </>
  ),
  USDT: (
    <>
      <circle cx="16" cy="16" r="16" fill="#26A17B" />
      <path d="M8.5 8.6h15v3.3h-5.6V24h-3.8V11.9H8.5z" fill={W} />
      <ellipse cx="16" cy="15.6" rx="8.4" ry="2.4" fill="none" stroke={W} strokeWidth="1.5" />
    </>
  ),
  ETH: (
    <>
      <circle cx="16" cy="16" r="16" fill="#627EEA" />
      <path d="M16 5v8.1l6.9 3.1z" fill={W} fillOpacity=".6" />
      <path d="M16 5 9.1 16.2l6.9-3.1z" fill={W} />
      <path d="M16 21.5v5.5l6.9-9.6z" fill={W} fillOpacity=".6" />
      <path d="M16 27v-5.5l-6.9-4.1z" fill={W} />
      <path d="m16 20.2 6.9-4-6.9-3.1z" fill={W} fillOpacity=".2" />
      <path d="m9.1 16.2 6.9 4v-7.1z" fill={W} fillOpacity=".6" />
    </>
  ),
  BTC: (
    <>
      <circle cx="16" cy="16" r="16" fill="#F7931A" />
      <g transform="rotate(14 16 16)">
        <path
          d="M12.2 9.8h5.2c2 0 3.3 1 3.3 2.7 0 1.2-.7 2-1.7 2.3 1.4.3 2.3 1.2 2.3 2.7 0 2-1.5 3.1-3.8 3.1h-5.3M13.6 9.8v11.8M13.6 15.4h4.6M14.6 7.6v2.2M17.4 7.6v2.2M14.6 21.6v2.2M17.4 21.6v2.2"
          fill="none"
          stroke={W}
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>
    </>
  ),
  SOL: (
    <>
      <defs>
        <linearGradient id="sol-g" x1="8" y1="24" x2="24" y2="8" gradientUnits="userSpaceOnUse">
          <stop stopColor="#9945FF" />
          <stop offset="1" stopColor="#14F195" />
        </linearGradient>
      </defs>
      <circle cx="16" cy="16" r="16" fill="#101114" />
      <path d="M11 9.5h12.2l-2.2 2.4H8.8zM8.8 14.8H21l2.2 2.4H11zM11 20.1h12.2l-2.2 2.4H8.8z" fill="url(#sol-g)" />
    </>
  ),
  BNB: (
    <>
      <circle cx="16" cy="16" r="16" fill="#F3BA2F" />
      <path d="m16 6.8 3.3 3.3-3.3 3.3-3.3-3.3zM16 18.6l3.3 3.3-3.3 3.3-3.3-3.3zM9.9 12.7l3.3 3.3-3.3 3.3L6.6 16zM22.1 12.7l3.3 3.3-3.3 3.3-3.3-3.3zM16 13.2l2.8 2.8-2.8 2.8-2.8-2.8z" fill={W} />
    </>
  ),
};
MARKS.WETH = MARKS.ETH;
MARKS.WBTC = MARKS.BTC;

/** Networks that share a coin's mark; the rest get a coloured dot. */
const CHAIN_MARK: Record<string, string> = { ethereum: "ETH", bsc: "BNB", solana: "SOL", bitcoin: "BTC" };

export function CoinMark({ symbol, size }: { symbol: string; size: number }) {
  const mark = MARKS[symbol];
  if (!mark) return null;
  return (
    <svg className="coin-mark" viewBox="0 0 32 32" width={size} height={size} aria-hidden="true">
      {mark}
    </svg>
  );
}

export const hasMark = (symbol: string) => symbol in MARKS;
export const chainMark = (chain: string) => CHAIN_MARK[chain];
