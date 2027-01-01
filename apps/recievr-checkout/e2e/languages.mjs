/** The checkout's language lists, for the browser tests, which run as plain JavaScript. */
import { readFileSync } from "node:fs";

const read = (code) => {
  const file = readFileSync(new URL(`../src/lang/${code}.ts`, import.meta.url), "utf8");
  return Object.fromEntries(file.split("\n").filter((l) => l.startsWith("  \"")).map((l) => Object.entries(JSON.parse(`{${l.trim().replace(/,$/, "")}}`))[0]));
};
export const es = read("es");
export const pt = read("pt");
export const fr = read("fr");
