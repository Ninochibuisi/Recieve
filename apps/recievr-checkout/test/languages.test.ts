import { RECEIPT_CONSENT, reportAnswer, type ReportOutcome } from "../../../packages/recievr-engine/src/index";
import { rejectionMessage } from "@recievr/core";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { LANGUAGES, currentLang, keepWords, pickLang, say, setLang, t, type Lang } from "../src/i18n";
import { es } from "../src/lang/es";
import { fr } from "../src/lang/fr";
import { pt } from "../src/lang/pt";
import { FROM_SERVER } from "../src/lang/server";
import { allKeys, untranslated } from "./keys";

for (const [l, words] of [["es", es], ["fr", fr], ["pt", pt]] as const) keepWords(l, words);

const words = { es, pt, fr };
const names = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort();

test("every language has every text, nothing left over, and the same blanks to fill", () => {
  const keys = allKeys();
  assert.ok(keys.length > 300);
  for (const [lang, w] of Object.entries(words)) {
    assert.deepEqual(keys.filter((k) => !w[k]?.trim()), [], `${lang} is missing texts`);
    assert.deepEqual(Object.keys(w).filter((k) => !keys.includes(k)), [], `${lang} has texts nothing shows`);
    for (const k of keys) assert.deepEqual(names(w[k] as string), names(k), `${lang}: ${k}`);
    for (const k of keys) assert.doesNotMatch(w[k] as string, /[—–]/, `${lang}: ${k}`);
  }
});

test("no screen has words written straight into it", () => {
  assert.deepEqual(untranslated().filter((x) => !x.endsWith("you@example.com")), []);
});

test("the customer's choice wins, then the shop's link, then the browser", () => {
  assert.equal(pickLang(null, null, ["pt-BR", "en"]), "pt");
  assert.equal(pickLang(null, null, ["de-DE", "fr-CA"]), "fr");
  assert.equal(pickLang(null, "es", ["fr"]), "es");
  assert.equal(pickLang("en", "es", ["fr"]), "en");
  assert.equal(pickLang("constructor", "xx", ["de"]), "en");
});

test("a missing text shows in English and names are never treated as blanks", () => {
  setLang("es");
  assert.equal(t("Not translated"), "Not translated");
  assert.equal(t("{merchantName} receives", { merchantName: "{name} $& Shop" }), "{name} $& Shop recibe");
  setLang("en");
});

test("everything the server can tell a customer is translated", () => {
  const outcomes: ReportOutcome[] = ["complete", "found", "already_seen", "not_yet_visible", "not_to_this_order", "wrong_coin", "wrong_network", "status", "needs_person"];
  const said = new Set<string>([RECEIPT_CONSENT]);
  for (const o of outcomes)
    for (const state of ["awaiting_payment", "confirming", "settled"])
      for (const net of [{ chainName: "Base", otherChainName: "Arbitrum" }, {}]) {
        if (o === "wrong_network" && !("chainName" in net)) continue; // only given once both networks are known
        const a = reportAnswer(o, { merchant: "Acme (Lagos) Ltd.", state, ...net });
        said.add(a.title).add(a.body);
      }
  for (const r of ["blocklisted", "test_network_coin", "not_verified_for_deposit", "fee_on_transfer", "too_few_price_sources", "stablecoin_off_parity"] as const) said.add(rejectionMessage(r));
  // Refusals while choosing how to pay, read from the engine so a new one can't be missed.
  const engine = readFileSync(new URL("../../../packages/recievr-engine/src/engine.ts", import.meta.url), "utf8");
  for (const m of engine.matchAll(/EngineError\("QUOTE_REFUSED", (?:"([^"]+)"|`([^`]+)`)\)/g)) said.add(m[1] ?? (m[2] as string).replace(/\$\{[^}]*Symbol\}/, "TRX").replace(/\$\$\{[^}]*\}/, "$5").replace(/\$\{[^}]*\}/, "Tron"));
  // And what a customer paying from their bank can be told.
  const local = (f: string) => readFileSync(new URL(`../../../packages/recievr-local/src/${f}.ts`, import.meta.url), "utf8");
  for (const m of (local("desk").split("Money arrived in a partner's account")[0] + local("people")).matchAll(/LocalError\("(?!NOT_FOUND)[A-Z_]+", "([^"]+)"\)/g)) said.add(m[1] as string);
  // And by card.
  const cards = ["../../../packages/recievr-cards/src/desk.ts", "../../../services/recievr-api/src/cards.ts"].map((f) => readFileSync(new URL(f, import.meta.url), "utf8").split("/* ---------- the buyer").at(-1)).join("");
  for (const m of cards.matchAll(/CardError\("(?!NOT_FOUND)[A-Z_]+", "([^"]+)"\)/g)) said.add(m[1] as string);
  // And while their money waits for an order.
  const hold = readFileSync(new URL("../../../packages/recievr-hold/src/desk.ts", import.meta.url), "utf8").split("/* ---------- the shop")[0] as string;
  for (const m of hold.matchAll(/HoldError\("(?!NOT_FOUND)[A-Z_]+", (?:h\.stage === "held" \? "([^"]+)" : )?"([^"]+)"\)/g)) for (const x of [m[1], m[2]]) if (x && x !== "This is already paid.") said.add(x);
  assert.ok(said.size > 58);
  for (const lang of Object.keys(LANGUAGES).filter((l) => l !== "en") as Lang[]) {
    setLang(lang);
    assert.equal(currentLang(), lang);
    assert.deepEqual([...said].filter((s) => say(s) === s), [], lang);
    assert.match(say("Acme (Lagos) Ltd. has it. Your receipt is on this page."), /Acme \(Lagos\) Ltd\./);
  }
  setLang("en");
  assert.equal(new Set(FROM_SERVER).size, FROM_SERVER.length);
});
