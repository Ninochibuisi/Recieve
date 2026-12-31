/**
 * Is the name on a bank transfer the customer's? Paying from someone else's account is how stolen money moves, so an
 * unclear answer is never "yes". Banks reorder names, drop accents, shorten middle names to a letter and add titles.
 */
const TITLES = new Set(["mr", "mrs", "ms", "miss", "dr", "prof", "chief", "alhaji", "alhaja", "engr", "barr", "rev", "sir", "madam"]);

const parts = (x: string) =>
  x
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/['’`.]/g, "")
    .split(/[^\p{L}]+/u)
    .filter((w) => w && !TITLES.has(w));

/** yes: the same person's name. no: someone else's. unsure: a person has to look. */
export function sameName(customer: string, sender: string): "yes" | "no" | "unsure" {
  const [a, b] = [parts(customer), parts(sender)].sort((x, y) => x.length - y.length) as [string[], string[]];
  if (a.length < 2) return a.length && a.every((w) => b.includes(w)) ? "unsure" : "no";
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
