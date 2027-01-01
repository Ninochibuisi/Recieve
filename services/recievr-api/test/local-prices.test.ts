import assert from "node:assert/strict";
import { test } from "node:test";
import { LocalPrices, parseEcb, type LocalRates } from "../src/local-prices.js";
import { harness } from "./harness.js";

/** The rates the bank published for 28 December 2026, in the shape of its daily file. */
const RATES = "USD 1.0677, JPY 173.58, CZK 24.518, DKK 7.4747, GBP 0.83538, HUF 365.85, PLN 4.4430, SEK 11.2335, CHF 0.9237, NOK 10.6288, TRY 55.1446, AUD 1.6424, BRL 6.0621, CAD 1.5321, CNY 7.1355, IDR 19696.93, INR 99.8255, MXN 21.3089, PHP 68.815, ZAR 19.0743";
const file = (day = "2026-12-28", rates = RATES) =>
  `<?xml version="1.0"?><gesmes:Envelope><Cube><Cube time='${day}'>${rates.split(", ").map((r) => `<Cube currency='${r.split(" ")[0]}' rate='${r.split(" ")[1]}'/>`).join("")}</Cube></Cube></gesmes:Envelope>`;

test("the bank's euro rates become rates per dollar", () => {
  const r = parseEcb(file())!;
  assert.equal(r.asOf, "2026-12-28");
  assert.equal(r.perUsd.EUR!.toFixed(4), "0.9366");
  assert.equal(r.perUsd.MXN!.toFixed(3), "19.958");
  assert.equal(r.perUsd.XOF!.toFixed(2), "614.36");
  for (const c of ["USD", "NGN", "CNY", "IDR", "TRY"]) assert.equal(r.perUsd[c], undefined, c);
});

test("anything that isn't plainly the bank's file is refused", () => {
  for (const bad of ["", "<html>busy</html>", file("soon"), file("2026-12-28", "USD 1.06"), file("2026-12-28", RATES.replace("USD 1.0677", "USD 106.77")), file("2026-12-28", RATES.replace("USD 1.0677", "USD -1"))]) assert.equal(parseEcb(bad), null, bad.slice(0, 80));
});

test("rates survive an outage, never go backwards, and stop showing when old", async () => {
  let now = Date.parse("2026-12-28T17:00:00Z");
  let answer = () => Promise.resolve(file());
  const p = new LocalPrices(() => answer(), () => now);
  assert.equal(p.current(), null);
  assert.equal(await p.refresh(), true);
  answer = () => Promise.reject(new Error("down"));
  assert.equal(await p.refresh(), false);
  assert.equal(p.current()?.asOf, "2026-12-28");
  for (const day of ["2026-12-23", "2027-06-01"]) {
    answer = () => Promise.resolve(file(day));
    assert.equal(await p.refresh(), false, day);
  }
  now = Date.parse("2027-01-03T00:00:01Z");
  assert.equal(p.current(), null);
});

test("the checkout carries the rates only while they are good, and they never touch the amount to pay", async () => {
  let rates: LocalRates | null = parseEcb(file());
  const h = await harness({ localRates: () => rates });
  const m = await h.merchant();
  const s = await h.session(m.api_key);
  const headers = { "x-checkout-token": s.client_token };
  const view = async () => (await h.app.inject({ url: "/v1/checkout", headers })).json();
  const quote = async (v: { options: { id: string; modes: string[]; symbol: string }[] }) => {
    const o = v.options.find((x) => x.symbol === "USDC" && x.modes.includes("deposit"))!;
    return (await h.app.inject({ method: "POST", url: "/v1/checkout/quote", headers, payload: { option_id: o.id, mode: "deposit" } })).json().payAmount;
  };
  const withRates = await view();
  assert.equal(withRates.localRates.asOf, "2026-12-28");
  const paid = await quote(withRates);
  rates = null;
  const without = await view();
  assert.equal(without.localRates, undefined);
  assert.equal(without.amountCents, withRates.amountCents);
  assert.equal(await quote(without), paid);
});
