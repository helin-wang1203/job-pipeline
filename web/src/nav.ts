import { useEffect } from "react";

/** Client-side navigation: App listens for popstate, so pushing a path and announcing it switches the view. */
export function navigate(path: string): void {
  if (!confirmLeave()) return;
  history.pushState(null, "", path);
  dispatchEvent(new PopStateEvent("popstate"));
}

/** An onClick for a link to an app path that keeps a plain click in the app and lets a modified click open a tab. */
export function linkTo(path: string) {
  return (e: { preventDefault(): void; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; button: number }) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    navigate(path);
  };
}

// Views with unsaved edits; leaving one asks first.
const unsaved = new Set<symbol>();

/** Whether to leave the current view: true unless it has unsaved edits and the owner says to stay. */
export function confirmLeave(): boolean {
  return unsaved.size === 0 || confirm("This page has unsaved edits. Leave and discard them?");
}

/** While `dirty`, links in the app ask before leaving, and so does closing or reloading the tab. */
export function useUnsavedGuard(dirty: boolean): void {
  useEffect(() => {
    if (!dirty) return;
    const key = Symbol("unsaved");
    unsaved.add(key);
    const onUnload = (e: BeforeUnloadEvent) => e.preventDefault();
    addEventListener("beforeunload", onUnload);
    return () => {
      unsaved.delete(key);
      removeEventListener("beforeunload", onUnload);
    };
  }, [dirty]);
}
