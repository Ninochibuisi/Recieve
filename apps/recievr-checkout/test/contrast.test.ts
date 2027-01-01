/**
 * Every text colour in the hierarchy must be readable on the backgrounds it
 * is used on (WCAG AA: 4.5:1 for text, 3:1 for large display figures and
 * non-text marks). Reads the tokens straight from the stylesheet, light and
 * dark, so a colour change that breaks readability fails the build.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const look = read("../../../brand/look.css");
const css = read("../src/styles.css");

const hexes = (block: string) => Object.fromEntries([...block.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-f]{6})\s*;/gi)].map((m) => [m[1] as string, (m[2] as string).toLowerCase()]));
const darkAt = look.indexOf("@media (prefers-color-scheme: dark)");
const brand = { light: hexes(look.slice(0, darkAt)), dark: hexes(look.slice(darkAt, look.indexOf("/* ----------", darkAt))) };
/** This page's names, each pointing at a brand colour. */
const names = [...css.slice(css.indexOf(":root {"), css.indexOf("/* ---------- base")).matchAll(/--([a-z0-9-]+):\s*var\(--(b-[a-z0-9-]+)\)/g)].map((m) => [m[1] as string, m[2] as string] as const);
const theme = (b: Record<string, string>) => ({ ...b, ...Object.fromEntries(names.flatMap(([n, to]) => (b[to] ? [[n, b[to] as string]] : []))) }) as Record<string, string>;
const LIGHT = theme(brand.light);
const DARK = theme({ ...brand.light, ...brand.dark });

const lum = (hex: string) => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * (c[0] as number) + 0.7152 * (c[1] as number) + 0.0722 * (c[2] as number);
};
export const ratio = (a: string, b: string) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
};

// [foreground, background, minimum, where it is used]
const PAIRS: [string, string, number, string][] = [
  // the look every app shares
  ["b-on-ink", "b-hero", 4.5, "the amount"],
  ["b-on-ink-2", "b-hero", 4.5, "labels on ink"],
  ["b-on-ink-2", "b-ink", 4.5, "the floating menu"],
  ["b-ink", "b-lime", 4.5, "words on lime"],
  ["b-lime-text", "b-lime-soft", 4.5, "test mode"],
  ["b-on-act", "b-act", 4.5, "the main button"],
  ["b-on-act", "b-act-hover", 4.5, "the main button, pointed at"],
  ["b-warn", "b-warn-soft", 4.5, "a note that warns"],
  ["b-bad", "b-bad-soft", 4.5, "a note that stops"],
  ["b-ok", "b-card", 3, "the block for paid"],
  ["b-warn", "b-card", 4.5, "a payment that needs a look"],
  ["b-bad", "b-card", 4.5, "a payment that stopped"],
  ...["surface", "surface-2", "surface-3", "canvas"].flatMap((bg) => [
    ["text-1", bg, 4.5, "primary text"] as [string, string, number, string],
    ["text-2", bg, 4.5, "supporting text"] as [string, string, number, string],
    ["text-3", bg, 4.5, "labels and metadata"] as [string, string, number, string],
  ]),
  ["accent-700", "accent-50", 4.5, "tag"],
  ["on-accent-solid", "accent-solid", 4.5, "selected chip, step number"],
  ["accent-600", "surface", 4.5, "links"],
  ["accent-600", "surface-2", 3, "merge mark, ring (non-text)"],
  ["success", "surface", 4.5, "verified domain, copy echo"],
  ["success", "success-bg", 4.5, "match result, safe tag"],
  ["warning", "warning-bg", 4.5, "notices, cautions"],
  ["warning", "surface", 4.5, "failed check text"],
  ["danger", "danger-bg", 4.5, "paste mismatch"],
];

for (const [name, t] of [["light", LIGHT], ["dark", DARK]] as const) {
  test(`${name}: text colours are readable on their backgrounds`, () => {
    const failures: string[] = [];
    for (const [fg, bg, min, use] of PAIRS) {
      const a = t[fg];
      const b = t[bg];
      assert.ok(a && b, `missing token ${fg} or ${bg}`);
      const r = ratio(a, b);
      if (r < min) failures.push(`${fg} on ${bg} (${use}): ${r.toFixed(2)} < ${min}`);
    }
    assert.deepEqual(failures, []);
  });

  test(`${name}: white text is readable on the green fill`, () => {
    const failures = ["success-solid"]
      .map((fill) => [fill, ratio("#ffffff", t[fill] as string)] as const)
      .filter(([, r]) => r < 4.5)
      .map(([fill, r]) => `white on ${fill}: ${r.toFixed(2)}`);
    assert.deepEqual(failures, []);
  });
}

test("the hierarchy has an ink accent and one green, one amber and one red family in both themes", () => {
  for (const t of [LIGHT, DARK]) {
    for (const k of ["accent-50", "accent-600", "accent-700", "accent-solid", "on-accent-solid", "success", "success-bg", "success-solid", "warning", "warning-bg", "danger", "danger-bg", "text-1", "text-2", "text-3", "surface", "canvas"]) assert.ok(t[k], k);
  }
});
