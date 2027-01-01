import { useEffect, useRef } from "react";

/** Calls `f` now and then again and again, never two at once, until the screen changes. A miss waits for the next. */
export function useEvery(ms: number, on: boolean, f: () => Promise<unknown>) {
  const latest = useRef(f);
  latest.current = f;
  useEffect(() => {
    if (!on) return;
    let timer: ReturnType<typeof setTimeout>;
    let over = false;
    const run = async () => {
      await latest.current().catch(() => undefined);
      if (!over) timer = setTimeout(run, ms);
    };
    void run();
    return () => {
      over = true;
      clearTimeout(timer);
    };
  }, [ms, on]);
}
