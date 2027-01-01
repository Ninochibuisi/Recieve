/**
 * The checkout in the customer's language. The English text is the key, so a string without a translation shows in
 * English instead of breaking. Amounts, addresses and network names are never translated or reformatted: what is
 * read must match what is sent.
 */
import { Fragment, type ReactNode } from "react";
import { FROM_SERVER } from "./lang/server";

export const LANGUAGES = { en: "English", es: "Español", pt: "Português", fr: "Français" } as const;
export type Lang = keyof typeof LANGUAGES;
type Words = Record<string, string>;
/** Only the language someone reads is ever downloaded. */
const WORDS: Partial<Record<Lang, Words>> = {};
export const keepWords = (l: Lang, words: Words) => void (WORDS[l] = words);
const FETCH: Record<Exclude<Lang, "en">, () => Promise<Words>> = {
  es: () => import("./lang/es").then((m) => m.es),
  fr: () => import("./lang/fr").then((m) => m.fr),
  pt: () => import("./lang/pt").then((m) => m.pt),
};
/** Ready to show in this language. False when its words couldn't be fetched: the page stays readable as it is. */
export async function loadLang(l: Lang): Promise<boolean> {
  if (l === "en" || WORDS[l]) return true;
  try {
    keepWords(l, await FETCH[l]());
    return true;
  } catch {
    return false;
  }
}
const KEY = "recievr:lang";
const known = (v: string | null | undefined): Lang | null => {
  const l = v?.toLowerCase().split(/[-_]/)[0] ?? "";
  return Object.hasOwn(LANGUAGES, l) ? (l as Lang) : null;
};

/** The customer's own choice, then the shop's link (?lang=es), then the first of the browser's languages we have. */
export function pickLang(saved: string | null, asked: string | null, browser: readonly string[]): Lang {
  return known(saved) ?? known(asked) ?? browser.map(known).find((l) => l !== null) ?? "en";
}

let lang: Lang = "en";
export const currentLang = () => lang;
export function setLang(l: Lang, remember = false) {
  lang = l;
  if (typeof document !== "undefined") document.documentElement.lang = l;
  if (!remember) return;
  try {
    localStorage.setItem(KEY, l);
  } catch {
    /* private window: it lasts for this visit */
  }
}
export async function startLang() {
  let saved: string | null = null;
  try {
    saved = localStorage.getItem(KEY);
  } catch {
    /* private window */
  }
  const l = pickLang(saved, new URLSearchParams(location.search).get("lang"), navigator.languages ?? [navigator.language]);
  setLang((await loadLang(l)) ? l : "en");
}

const lookup = (key: string) => WORDS[lang]?.[key] ?? key;

export function t(key: string, vars?: Record<string, string | number>): string {
  const s = lookup(key);
  return vars ? s.replace(/\{(\w+)\}/g, (whole, name: string) => (Object.hasOwn(vars, name) ? String(vars[name]) : whole)) : s;
}

/** The same, for a sentence with bold text, links or buttons inside it. Word order is the translation's. */
export function T({ k, v }: { k: string; v: Record<string, ReactNode> }) {
  return (
    <>
      {lookup(k)
        .split(/(\{\w+\})/)
        .map((part, i) => {
          const name = /^\{(\w+)\}$/.exec(part)?.[1];
          return <Fragment key={i}>{name && Object.hasOwn(v, name) ? v[name] : part}</Fragment>;
        })}
    </>
  );
}

/** Dates read in the customer's language; the month is always a word, so 3 April is never 4 March. */
export const dateLocale = () => (lang === "en" ? "en-GB" : lang);

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Words from the server (answers to a report, refusals), which arrive in English with the names already filled in. */
export function say(text: string): string {
  const words = WORDS[lang];
  if (!words || Object.hasOwn(words, text)) return t(text);
  for (const key of FROM_SERVER) {
    const names: string[] = [];
    const m = new RegExp(`^${key.split(/(\{\w+\})/).map((p) => (/^\{\w+\}$/.test(p) ? (names.push(p.slice(1, -1)), "(.+?)") : escaped(p))).join("")}$`).exec(text);
    if (m) return t(key, Object.fromEntries(names.map((n, i) => [n, m[i + 1] as string])));
  }
  return text;
}
