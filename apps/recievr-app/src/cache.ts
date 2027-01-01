/**
 * What a page last showed, kept while the tab is open. Going back to it is instant, and the fresh answer replaces the
 * old one quietly. Pages that need the same thing share one request.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useSales } from "./live";
import { site } from "./site";
import { errText } from "./words";

const kept = new Map<string, unknown>();
const asking = new Map<string, Promise<unknown>>();
/** Goes up when everything is dropped, so an answer to the last person's question is never kept for the next. */
let era = 0;

/** At sign-out: nothing of theirs stays for whoever signs in next. */
export function forget(): void {
  era++;
  kept.clear();
  asking.clear();
}

/** What's kept under this name already, without asking for it. */
export const peek = <T>(name: string): T | null => (kept.get(`${site.mode}:${name}`) as T | undefined) ?? null;

export function useKept<T>(name: string, get: () => Promise<T>, failed: string, everyMs = 30_000): { data: T | null; error: string | null; reload: () => void } {
  const key = `${site.mode}:${name}`;
  const [data, setData] = useState<T | null>(() => (kept.get(key) as T | undefined) ?? null);
  const [error, setError] = useState<string | null>(null);
  const fetcher = useRef(get);
  fetcher.current = get;
  const here = useRef(true);
  const load = useCallback(
    async (fresh: boolean) => {
      const mine = era;
      let going = asking.get(key) as Promise<T> | undefined;
      if (!going || fresh) {
        going = fetcher.current();
        asking.set(key, going);
      }
      try {
        const v = await going;
        if (mine !== era) return;
        kept.set(key, v);
        if (here.current) {
          setData(v);
          setError(null);
        }
      } catch (e) {
        if (here.current) setError(errText(e, failed));
      } finally {
        if (asking.get(key) === going) asking.delete(key);
      }
    },
    [key, failed],
  );
  const reload = useCallback(() => void load(true), [load]);
  useSales(reload);
  useEffect(() => {
    here.current = true;
    void load(false);
    const look = () => document.visibilityState === "visible" && void load(false);
    const t = setInterval(look, everyMs);
    document.addEventListener("visibilitychange", look);
    return () => {
      here.current = false;
      clearInterval(t);
      document.removeEventListener("visibilitychange", look);
    };
  }, [load, everyMs]);
  return { data, error, reload };
}
