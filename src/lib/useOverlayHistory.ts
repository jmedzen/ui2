'use client';

import { useEffect, useRef } from 'react';

/**
 * Lets the phone's Back gesture (or Android's back button) close an overlay
 * such as the course drawer or the settings dialog, instead of leaving the
 * course underneath.
 *
 * Opening pushes a history entry tagged `{ overlay: key }` at the same URL.
 * Back pops it, and `popstate` closes the overlay. Closing by any other means
 * (✕, Esc, the backdrop) removes the entry again with `history.back()`, so
 * entries do not pile up. If something else replaced the entry meanwhile
 * (opening a course from the drawer replaces it with the course URL), nothing
 * is undone.
 */
export function useOverlayHistory(key: string, isOpen: boolean, close: () => void): void {
  const closeRef = useRef(close);
  useEffect(() => {
    closeRef.current = close;
  }, [close]);

  useEffect(() => {
    if (!isOpen || typeof window === 'undefined') return;

    const base = (window.history.state as Record<string, unknown> | null) ?? {};
    window.history.pushState({ ...base, overlay: key }, '');
    let poppedByBack = false;

    const handlePop = () => {
      const state = window.history.state as { overlay?: string } | null;
      if (state?.overlay === key) return;
      poppedByBack = true;
      closeRef.current();
    };
    window.addEventListener('popstate', handlePop);

    return () => {
      window.removeEventListener('popstate', handlePop);
      const state = window.history.state as { overlay?: string } | null;
      if (!poppedByBack && state?.overlay === key) {
        window.history.back();
      }
    };
  }, [key, isOpen]);
}

/** Whether the current history entry belongs to an open overlay. */
export function isOverlayHistoryEntry(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean((window.history.state as { overlay?: string } | null)?.overlay);
}
