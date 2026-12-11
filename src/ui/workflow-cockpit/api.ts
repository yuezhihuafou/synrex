import { useEffect, useRef } from "react";
export async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { credentials: "same-origin", cache: "no-store", ...init });
  const data = await res.json().catch(() => ({})) as { error?: string };
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data as T;
}


/** One scheduler, no overlapping cycles; one abort controller per subscription. */
export function useCockpitPolling(poll: (signal: AbortSignal) => Promise<void>, selection: string) {
  const latest = useRef(poll);
  latest.current = poll;
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try { if (!document.hidden) await latest.current(controller.signal); }
      catch { /* transient failure; API actions expose their own errors */ }
      if (!controller.signal.aborted) timer = setTimeout(tick, 2500);
    };
    void tick();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [selection]);
}
