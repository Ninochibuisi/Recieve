/**
 * Is the name on a bank transfer the customer's? Paying from someone else's account is how stolen money moves, so an
 * unclear answer is never "yes". Banks everywhere reorder names, drop accents, shorten middle names to a letter, add
 * titles, and sometimes write a name in another alphabet.
 */
const TITLES = new Set("mr mrs ms miss dr prof chief alhaji alhaja engr barr rev sir madam sr sra srta herr frau mme mlle shri smt haji hajah ing".split(" "));
/** Small joining words some banks leave out: "Maria da Silva", "Ahmad bin Ali", "Jan van Dijk". */
const JOINING = new Set("bin binti bte ibn al el de da do dos das di del della der den la le van von y e".split(" "));
const LETTERS: Record<string, string> = { ß: "ss", ł: "l", ø: "o", đ: "d", ð: "d", ı: "i", æ: "a", œ: "o", þ: "th" };
/** Written without spaces between the parts of a name. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const ALPHABETS = ["Latin", "Cyrillic", "Greek", "Arabic", "Hebrew", "Devanagari", "Bengali", "Tamil", "Telugu", "Gujarati", "Gurmukhi", "Thai", "Ethiopic", "Han", "Hangul", "Hiragana", "Katakana"].map((s) => [s, new RegExp(`\\p{Script=${s}}`, "u")] as const);
const alphabet = (x: string) => ALPHABETS.find(([, r]) => r.test(x))?.[0] ?? "other";

function parts(x: string): string[] {
  const clean = x.normalize("NFKC").toLowerCase().replace(/['’`ʼ.]/g, "");
  if (UNSPACED.test(clean)) {
    const whole = clean.replace(/[^\p{L}\p{M}]/gu, "");
    return whole ? [whole] : [];
  }
  const words = clean.split(/[^\p{L}\p{M}]+/u).filter(Boolean).map((w) =>
    // An accent is decoration in these alphabets. In Hindi, Thai or Arabic the same kind of mark is part of the name.
    /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}]/u.test(w)
      ? w.replace(/[ßłøđðıæœþ]/g, (c) => LETTERS[c] as string).normalize("NFKD").replace(/\p{M}/gu, "").replace(/([aou])e/g, "$1")
      : w,
  );
  const named = words.filter((w) => !TITLES.has(w));
  const main = named.filter((w) => !JOINING.has(w));
  return main.length >= 2 ? main : named;
}

/**
 * yes: the same person's name. no: someone else's. unsure: a person has to look.
 * `oneName`: many people in this country have a single name, so one whole name that matches is enough.
 */
export function sameName(customer: string, sender: string, opts: { oneName?: boolean } = {}): "yes" | "no" | "unsure" {
  const [a, b] = [parts(customer), parts(sender)].sort((x, y) => x.length - y.length) as [string[], string[]];
  if (!a.length) return "no";
  // The same person in two alphabets can't be told apart from a stranger here, and calling it "no" would be a guess.
  if (alphabet(a[0] as string) !== alphabet(b[0] as string)) return "unsure";
  if (UNSPACED.test(a[0] as string)) return a[0] === b[0] ? ([...(a[0] as string)].length >= 2 ? "yes" : "unsure") : "no";
  if (a.length === 1) return a[0] === b[0] && b.length === 1 && [...(a[0] as string)].length >= 2 ? (opts.oneName ? "yes" : "unsure") : b.includes(a[0] as string) ? "unsure" : "no";
  const left = [...b];
  let full = 0;
  let missed = 0;
  // Whole names first, so a single letter can't use up the one a whole name needs.
  for (const w of [...a].sort((x, y) => y.length - x.length)) {
    const same = left.indexOf(w);
    const short = same >= 0 ? -1 : left.findIndex((o) => (w.length === 1 || o.length === 1) && w[0] === o[0]);
    if (same >= 0) left.splice(same, 1);
    else if (short >= 0) left.splice(short, 1);
    else missed++;
    if (same >= 0 && w.length > 1) full++;
  }
  if (full >= 2 && missed === 0) return "yes";
  return full >= 1 ? "unsure" : "no";
}
