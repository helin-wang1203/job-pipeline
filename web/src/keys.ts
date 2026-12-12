import { useEffect, useRef } from "react";

/** How a shortcut reads in the UI: ⌘ on a Mac, Ctrl elsewhere. */
export const MOD = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl+";

/**
 * Runs `handler` on ⌘ or Ctrl plus `key` ("s", "Enter") while `active`, in place of the browser's own
 * action (⌘S would save the web page). It works inside text fields and the LaTeX editor too. The
 * handler is read through a ref, so it always sees the newest state.
 */
export function useShortcut(key: string, handler: () => void, active = true): void {
  const latest = useRef(handler);
  latest.current = handler;
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== key.toLowerCase()) return;
      e.preventDefault();
      latest.current();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [key, active]);
}
