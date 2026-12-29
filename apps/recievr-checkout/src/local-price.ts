/**
 * "About €121" beside the dollar price. The currency comes from the region the customer set in their browser;
 * nobody's location is looked up. It is only ever shown, never sent back or used to work out what to pay.
 */
import type { SessionView } from "./api";
import { dateLocale } from "./i18n";

const EURO = "AT BE BG HR CY EE FI FR DE GR IE IT LV LT LU MT NL PT SK SI ES AD MC SM VA ME XK";
const CFA = "BJ BF CI GW ML NE SN TG";
const OTHERS: Record<string, string> = { AU: "AUD", BR: "BRL", CA: "CAD", CH: "CHF", LI: "CHF", CZ: "CZK", DK: "DKK", GB: "GBP", HK: "HKD", HU: "HUF", IL: "ILS", IN: "INR", IS: "ISK", JP: "JPY", KR: "KRW", MX: "MXN", MY: "MYR", NO: "NOK", NZ: "NZD", PH: "PHP", PL: "PLN", RO: "RON", SE: "SEK", SG: "SGD", TH: "THB", ZA: "ZAR" };

export function currencyFor(languages: readonly string[]): string | null {
  const region = languages.map((l) => /[-_]([A-Za-z]{2})(?:$|[-_])/.exec(l)?.[1]?.toUpperCase()).find(Boolean);
  if (!region) return null;
  if (EURO.split(" ").includes(region)) return "EUR";
  if (CFA.split(" ").includes(region)) return "XOF";
  return Object.hasOwn(OTHERS, region) ? (OTHERS[region] as string) : null;
}

export function localPrice(cents: number, rates: SessionView["localRates"], languages: readonly string[]): { amount: string; date: string } | null {
  const currency = currencyFor(languages);
  const rate = currency && rates && Object.hasOwn(rates.perUsd, currency) ? rates.perUsd[currency] : undefined;
  if (!currency || !rates || !rate || !(rate > 0)) return null;
  const value = (cents / 100) * rate;
  // It's an estimate, so no false precision: whole units from 100 up.
  const amount = new Intl.NumberFormat(dateLocale(), { style: "currency", currency, ...(value >= 100 ? { maximumFractionDigits: 0 } : {}) }).format(value);
  return { amount, date: new Date(`${rates.asOf}T12:00:00Z`).toLocaleDateString(dateLocale(), { day: "numeric", month: "short", timeZone: "UTC" }) };
}
