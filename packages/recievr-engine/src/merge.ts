/**
 * Saving a business's record without undoing anyone else's change to it.
 *
 * A record is read, changed and written back whole, and other changes can land in between: a customer opening a
 * payment link while the owner changes the payout address. So a save says what it read and what it wants, and only
 * the difference is applied to the record as it stands, inside the store's lock.
 */
import type { InvoicePart, Merchant, PaymentLink } from "./engine.js";
import { encode } from "./store.js";

type Obj = Record<string, unknown>;
const same = (a: unknown, b: unknown) => a === b || (a !== undefined && b !== undefined && encode(a) === encode(b));

/** Applies the fields that changed from `before` to `after` onto `now`. */
function fields(now: Obj, before: Obj, after: Obj, special: Record<string, (now: never, before: never, after: never) => unknown> = {}): Obj {
  const out = { ...now };
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (same(before[k], after[k])) continue;
    const value = special[k] ? (special[k] as (n: unknown, b: unknown, a: unknown) => unknown)(now[k], before[k], after[k]) : after[k];
    if (value === undefined) delete out[k];
    else out[k] = value;
  }
  return out;
}

/** The same for a list whose items have ids: items added, removed and changed, each on its own. */
const list = (id: string, item: (now: Obj, before: Obj, after: Obj) => Obj = fields) => (now: Obj[] = [], before: Obj[] = [], after: Obj[] = []) => {
  const by = (l: Obj[]) => new Map(l.map((x) => [x[id], x]));
  const [n, b, a] = [by(now), by(before), by(after)];
  const added = after.filter((x) => !b.has(x[id]) && !n.has(x[id]));
  const kept = now.flatMap((x) => {
    const was = b.get(x[id]);
    const next = a.get(x[id]);
    if (!was) return [x];
    return next ? [item(x, was, next)] : [];
  });
  return added.length && after[0] === added[0] ? [...added, ...kept] : [...kept, ...added];
};
const map = (now: Obj = {}, before: Obj = {}, after: Obj = {}) => fields(now, before, after);

/** Checkout ids: one added meanwhile is never dropped, and one let go on purpose stays gone. */
const ids = (now: string[] = [], before: string[] = [], after: string[] = []) => [...now.filter((x) => !before.includes(x) || after.includes(x)), ...after.filter((x) => !before.includes(x) && !now.includes(x))];
/** Every checkout started for a part is kept, and a part once asked for stays asked for. */
const parts = (now: InvoicePart[] = [], before: InvoicePart[] = [], after: InvoicePart[] = []) =>
  after.map((p, i) => {
    const tried = ids(now[i]?.tried, before[i]?.tried, p.tried);
    const askedAt = now[i]?.askedAt ?? p.askedAt;
    const { tried: _tried, ...rest } = p;
    return { ...rest, ...(askedAt ? { askedAt } : {}), ...(tried.length ? { tried } : {}) };
  });
const link = (now: Obj, before: Obj, after: Obj) => fields(now, before, after, { parts, tracked: ids, opened: (n: number, b: number, a: number) => n + (a - b) } satisfies Partial<Record<keyof PaymentLink, unknown>> as never);

export function mergeMerchant(now: Merchant, before: Merchant, after: Merchant): Merchant {
  return fields(now as unknown as Obj, before as unknown as Obj, after as unknown as Obj, {
    links: list("id", link),
    plans: list("id"),
    restrictedKeys: list("keyId"),
    incomeShares: list("id"),
    coinPayouts: map,
    networkPayouts: map,
    // Two servers giving a business its first wallet: the first one stands.
    vault: (n: unknown, _b: unknown, a: unknown) => n ?? a,
  } as never) as unknown as Merchant;
}
