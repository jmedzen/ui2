'use client';

import { useEffect } from 'react';
import { AUTO_SYNC_INTERVAL_MS, getSyncCode, hasLocalChanges, syncNow } from './learningSync';

/**
 * Keeps a device in sync while the site is open: once on load, every few
 * minutes when something changed, and when the page is hidden (phone locked,
 * tab switched), which is when a learner usually stops.
 */
export function useAutoSync(): void {
  useEffect(() => {
    if (getSyncCode()) void syncNow();
    const interval = setInterval(() => {
      if (getSyncCode() && document.visibilityState === 'visible' && hasLocalChanges()) void syncNow();
    }, AUTO_SYNC_INTERVAL_MS);
    const onVisibility = () => {
      if (!getSyncCode()) return;
      if (document.visibilityState === 'hidden' && hasLocalChanges()) void syncNow();
      if (document.visibilityState === 'visible') void syncNow();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);
}
