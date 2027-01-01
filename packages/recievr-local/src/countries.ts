/**
 * Where local payments could run. Every one is closed: opening a country takes its own legal answer, a market rate
 * from independent sources, and partners there. `methods` leaves out anything the sender can reverse (cards, PayPal,
 * bank debits, mobile money with reversals), because dollars released for a payment that is later reversed are gone.
 * Even these rails can return or freeze money after a fraud report, so confirm each one's rules before opening, and
 * never drop the name check.
 */
import type { Country } from "./match.js";

const c = (code: string, currency: string, methods: string[], over: Partial<Country> = {}): Country => ({ code, currency, methods, open: false, payMinutes: 15, maxCents: 100_000, needsId: true, maxSpreadBps: 300, ...over });

export const COUNTRIES: Record<string, Country> = Object.fromEntries(
  [
    // Americas
    c("BR", "BRL", ["pix"]),
    c("MX", "MXN", ["spei"]),
    // Europe
    ...["DE", "FR", "ES", "IT", "NL", "PT", "IE", "BE", "AT", "FI"].map((x) => c(x, "EUR", ["sepa_instant"])),
    c("GB", "GBP", ["faster_payments"]),
    // Asia
    c("IN", "INR", ["upi", "imps"], { oneName: true }),
    c("ID", "IDR", ["bi_fast"], { oneName: true }),
    c("PH", "PHP", ["instapay"]),
    c("TH", "THB", ["promptpay"]),
    c("SG", "SGD", ["paynow"]),
    // Africa
    c("KE", "KES", ["pesalink"]),
    c("NG", "NGN", ["nip"]),
    c("GH", "GHS", ["gip"]),
    c("ZA", "ZAR", ["payshap"]),
  ].map((x) => [x.code, x]),
);
