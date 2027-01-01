import assert from "node:assert/strict";
import { test } from "node:test";
import { setLang } from "../src/i18n";
import { currencyFor, localPrice } from "../src/local-price";

const rates = { asOf: "2026-12-28", perUsd: { EUR: 0.93659268, MXN: 19.95776, JPY: 162.57, XOF: 614.36 } };
const plain = (s?: string) => s?.replace(/\s/g, " ");

test("the currency follows the region set in the browser", () => {
  assert.equal(currencyFor(["es-MX", "en-US"]), "MXN");
  assert.equal(currencyFor(["fr", "fr-SN"]), "XOF");
  assert.equal(currencyFor(["zh-Hant-HK"]), "HKD");
  for (const l of ["en-US", "en-NG", "tr-TR", "id-ID", "zh-CN", "es-419", "en", "constructor"]) assert.equal(currencyFor([l]), null, l);
});

test("an estimate is rounded, dated, and absent without a rate", () => {
  assert.deepEqual(localPrice(12_900, rates, ["de-DE"]), { amount: "€121", date: "28 Dec" });
  assert.equal(localPrice(500, rates, ["de-DE"])?.amount, "€4.68");
  setLang("es");
  assert.match(plain(localPrice(12_900, rates, ["es-MX"])?.amount) ?? "", /2575 MXN|2\.575 MXN/);
  setLang("en");
  assert.equal(localPrice(12_900, undefined, ["de-DE"]), null);
  assert.equal(localPrice(12_900, rates, ["en-GB"]), null);
});
