/**
 * A shop's card: its finish, and a pattern of blocks that is only its own. Both come from the shop itself, so the same
 * shop looks the same on every page. The styles are in look.css (.pass).
 */
const FINISHES = ["moss", "slate", "lime", "mist"] as const;
export const ART_BOX = "0 0 216 144";

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  // Ids that differ by one digit must not look alike.
  h = Math.imul(h ^ (h >>> 16), 2246822507);
  h = Math.imul(h ^ (h >>> 13), 3266489909);
  return (h ^ (h >>> 16)) >>> 0;
}

/** How light a colour is, 0 to 1, so the words on it can be read. */
function light(hex: string): number {
  const part = (i: number) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * part(1) + 0.7152 * part(3) + 0.0722 * part(5);
}

export type Finish = { className: string; style?: Record<string, string> };

/** A card in the shop's own colour, with words that can be read on it. Null when it isn't a colour. */
export function ownFinish(color: string | null | undefined): Finish | null {
  if (!color || !/^#[0-9a-f]{6}$/i.test(color)) return null;
  const on = light(color) > 0.179 ? "#0b0d14" : "#ffffff";
  return { className: "pass pass-own", style: { "--c": color, "--on": on, "--on-2": on } };
}

export const finish = (id: string, color?: string | null): Finish => ownFinish(color) ?? { className: `pass pass-${FINISHES[hash(id) % FINISHES.length]}` };

/** Blocks scattered from the right edge, in an order only this shop has. */
export function art(id: string): { x: number; y: number; opacity: number }[] {
  const out: { x: number; y: number; opacity: number }[] = [];
  for (let c = 0; c < 9; c++)
    for (let r = 0; r < 6; r++) {
      const h = hash(`${id}:${c}:${r}`) % 100;
      if (h < 12 + c * 8) out.push({ x: c * 24, y: r * 24 + 2, opacity: 0.025 + c * 0.006 + (h % 5) * 0.01 });
    }
  return out;
}
