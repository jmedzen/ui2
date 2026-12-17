'use client';

/**
 * Retries a failed list load on its own, on the schedule in `autoRetry.ts`.
 *
 * One loop per list per course page: the caller passes a `key` (list + course)
 * and a new loop starts from the first wait when the key changes. Rules (the
 * loop itself is `AutoRetryLoop`):
 *  - a wait only runs while the tab is visible; going hidden pauses it, and
 *    coming back retries at once (still counted against the 34 attempts);
 *  - the browser's `online` event also retries at once;
 *  - success (not loading, no error) resets the loop;
 *  - "取消自動重試" stops it until the reader presses 重新載入, which starts a
 *    fresh loop; once all attempts are spent it stops the same way;
 *  - every timer and listener is removed on unmount or key change.
 */

import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import {
  AUTO_RETRY_MAX_ATTEMPTS,
  AUTO_RETRY_STORAGE_PREFIX,
  AutoRetryLoop,
  parseAttemptStamp,
  type AutoRetryPhase,
  type AutoRetrySnapshot
} from '@/lib/autoRetry';

export type { AutoRetryPhase };

export interface AutoRetryState {
  phase: AutoRetryPhase;
  /** Seconds until the next attempt while `phase === 'waiting'`. */
  secondsLeft: number;
  /** 1-based number of the next automatic attempt. */
  nextAttempt: number;
  maxAttempts: number;
  /** Retry now; also restarts a stopped or cancelled loop. */
  retryNow: () => void;
  /** Stop retrying automatically until the reader retries by hand. */
  cancel: () => void;
}

interface Options {
  key: string;
  failed: boolean;
  loading: boolean;
  retry: () => void;
}

const SERVER_SNAPSHOT: AutoRetrySnapshot = { phase: 'idle', dueAt: 0, delayS: 0, nextAttempt: 1 };

function makeLoop(key: string): AutoRetryLoop {
  const storageKey = AUTO_RETRY_STORAGE_PREFIX + key;
  return new AutoRetryLoop({
    now: () => Date.now(),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    isHidden: () => typeof document !== 'undefined' && document.visibilityState === 'hidden',
    readStamp: () => {
      try {
        return parseAttemptStamp(window.localStorage.getItem(storageKey));
      } catch {
        return null;
      }
    },
    writeStamp: (at) => {
      try {
        window.localStorage.setItem(storageKey, String(at));
      } catch {
        /* Private mode or full storage: the cross-tab guard is best effort. */
      }
    }
  });
}

export function useAutoRetry({ key, failed, loading, retry }: Options): AutoRetryState {
  // A fresh loop per list + course. Constructing one starts nothing.
  const loop = useMemo(() => makeLoop(key), [key]);
  useEffect(() => {
    loop.activate();
    return () => loop.dispose();
  }, [loop]);
  useEffect(() => {
    loop.setRetry(retry);
  }, [loop, retry]);

  const snap = useSyncExternalStore(loop.subscribe, loop.getSnapshot, () => SERVER_SNAPSHOT);

  useEffect(() => {
    loop.report(failed, loading);
  }, [loop, failed, loading]);

  useEffect(() => {
    const onVisibility = () => loop.visibilityChanged(document.visibilityState === 'hidden');
    const onOnline = () => loop.online();
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('online', onOnline);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('online', onOnline);
    };
  }, [loop]);

  // Countdown display, ticking only while a wait is running.
  const [now, setNow] = useState<number>(0);
  useEffect(() => {
    if (snap.phase !== 'waiting') return;
    const tick = () => setNow(Date.now());
    const id = setInterval(tick, 1000);
    const first = setTimeout(tick, 0);
    return () => {
      clearInterval(id);
      clearTimeout(first);
    };
  }, [snap.phase, snap.dueAt]);

  const secondsLeft =
    snap.phase === 'waiting' ? Math.min(snap.delayS, Math.max(0, (snap.dueAt - now) / 1000)) : 0;

  return {
    phase: snap.phase,
    secondsLeft,
    nextAttempt: snap.nextAttempt,
    maxAttempts: AUTO_RETRY_MAX_ATTEMPTS,
    retryNow: () => loop.retryNow(),
    cancel: () => loop.cancel()
  };
}
