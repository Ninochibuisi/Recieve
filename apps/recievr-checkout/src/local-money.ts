/** Names and money for paying from a bank account. No server needed for any of it. */
import { dateLocale } from "./i18n";

/** What people call each transfer in their own bank app. */
const METHODS: Record<string, string> = {
  pix: "Pix", spei: "SPEI", sepa_instant: "SEPA Instant", faster_payments: "Faster Payments", upi: "UPI", imps: "IMPS", bi_fast: "BI-FAST",
  instapay: "InstaPay", promptpay: "PromptPay", paynow: "PayNow", pesalink: "PesaLink", nip: "NIP", gip: "GIP", payshap: "PayShap",
};
export const methodName = (m: string) => METHODS[m] ?? m;

/** "R$ 109,80" from "10980": amounts arrive in the currency's smallest unit. */
export function localMoney(amount: string, currency: string): string {
  const f = new Intl.NumberFormat(dateLocale(), { style: "currency", currency });
  return f.format(Number(amount) / 10 ** (f.resolvedOptions().maximumFractionDigits ?? 2));
}
/** The same sum as a bank app takes it: digits and a point, nothing else. */
export function plainMoney(amount: string, currency: string): string {
  const d = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  return (Number(amount) / 10 ** d).toFixed(d);
}

/** The customer's likely country among those offered: their phone's region first, then the first on the list. */
export function likelyCountry(codes: readonly string[], languages: readonly string[]): string {
  for (const l of languages) {
    const region = new Intl.Locale(l).maximize().region;
    if (region && codes.includes(region)) return region;
  }
  return codes[0] ?? "";
}
