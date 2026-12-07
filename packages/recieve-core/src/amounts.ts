/**
 * Money arithmetic. Dollar amounts are integer cents (number). Token amounts
 * are integer base units (bigint). Floats never carry money.
 */

export type Cents = number;

export function assertCents(value: number, label = "amount"): asserts value is Cents {
  if (!Number.isSafeInteger(value)) throw new RangeError(`${label} must be a whole number of cents`);
}

export function assertPositiveCents(value: number, label = "amount"): asserts value is Cents {
  assertCents(value, label);
  if (value <= 0) throw new RangeError(`${label} must be more than zero`);
}

/** Dollar cents to base units of a dollar stablecoin with `decimals` decimals. Exact. */
export function centsToUnits(cents: Cents, decimals: number): bigint {
  assertCents(cents);
  if (decimals < 2) throw new RangeError("token has fewer than 2 decimals");
  return BigInt(cents) * 10n ** BigInt(decimals - 2);
}

/** Base units of a dollar stablecoin to cents, rounding down. */
export function unitsToCentsFloor(units: bigint, decimals: number): Cents {
  if (units < 0n) throw new RangeError("negative amount");
  if (decimals < 2) throw new RangeError("token has fewer than 2 decimals");
  const cents = units / 10n ** BigInt(decimals - 2);
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("amount too large");
  return Number(cents);
}

/** Cents rounded up: for limits, so a fraction of a cent always counts. */
export function unitsToCentsCeil(units: bigint, decimals: number): Cents {
  if (units < 0n) throw new RangeError("negative amount");
  if (decimals < 2) throw new RangeError("token has fewer than 2 decimals");
  const step = 10n ** BigInt(decimals - 2);
  const cents = (units + step - 1n) / step;
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("amount too large");
  return Number(cents);
}

export const BPS = 10_000n;

export function assertBps(bps: number, label = "basis points"): void {
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) throw new RangeError(`${label} must be a whole number from 0 to 10000`);
}

export function mulBpsFloor(units: bigint, bps: number): bigint {
  assertBps(bps);
  return (units * BigInt(bps)) / BPS;
}

export function ceilDiv(a: bigint, b: bigint): bigint {
  if (b <= 0n) throw new RangeError("divide by zero or negative");
  if (a < 0n) throw new RangeError("negative dividend");
  return (a + b - 1n) / b;
}

/** "12.5" with 6 decimals -> 12500000n. Rejects more precision than the token has. */
export function parseUnits(text: string, decimals: number): bigint {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (!m) throw new RangeError(`not a plain decimal amount: ${text}`);
  const whole = m[1] ?? "0";
  const frac = m[2] ?? "";
  if (frac.length > decimals) throw new RangeError(`more than ${decimals} decimal places`);
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
}

/**
 * Display form of a token amount. Rounds up when it trims digits, so the
 * figure a customer is told to send is never less than what is owed.
 */
export function formatUnits(units: bigint, decimals: number, maxFraction = decimals): string {
  if (units < 0n) throw new RangeError("negative amount");
  const shown = Math.min(maxFraction, decimals);
  const drop = 10n ** BigInt(decimals - shown);
  const rounded = ceilDiv(units, drop);
  const base = 10n ** BigInt(shown);
  const whole = rounded / base;
  let frac = shown > 0 ? (rounded % base).toString().padStart(shown, "0") : "";
  frac = frac.replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

/** "$1,234.50" for display only. Never parse this back. */
export function formatUsd(cents: Cents): string {
  assertCents(cents);
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}$${Math.floor(abs / 100).toLocaleString("en-US")}.${String(abs % 100).padStart(2, "0")}`;
}
