'use client';

import { useEffect, useSyncExternalStore } from 'react';

/**
 * The phone layout is chosen by available width (max-width: 960px), the same
 * breakpoint the stylesheet uses. Apple HIG layout.md: adapt to the space,
 * not the device.
 */
export const COMPACT_QUERY = '(max-width: 960px)';

function subscribe(onChange: () => void): () => void {
  if (typeof window === 'undefined' || !window.matchMedia) return () => {};
  const mq = window.matchMedia(COMPACT_QUERY);
  mq.addEventListener('change', onChange);
  return () => mq.removeEventListener('change', onChange);
}

function getSnapshot(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia(COMPACT_QUERY).matches;
}

function getServerSnapshot(): boolean {
  return false;
}

/** Whether the phone layout is in effect. */
export function useCompactLayout(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

/**
 * On phones the page itself scrolls (so Safari can collapse its toolbars and
 * a tap on the status bar scrolls to the top). While a sheet or the drawer is
 * open, the page behind it must not scroll along: this locks it.
 */
const lockOwners = new Set<string>();

export function useScrollLock(owner: string, active: boolean): void {
  useEffect(() => {
    if (!active || typeof document === 'undefined') return;
    lockOwners.add(owner);
    document.documentElement.classList.add('scroll-locked');
    return () => {
      lockOwners.delete(owner);
      if (lockOwners.size === 0) document.documentElement.classList.remove('scroll-locked');
    };
  }, [owner, active]);
}

/**
 * Whether this browser lets a page set a media element's volume. iOS Safari
 * does not: `volume` stays 1 and only the hardware buttons change loudness,
 * so a volume slider there does nothing.
 */
export function canSetMediaVolume(): boolean {
  if (typeof document === 'undefined') return true;
  try {
    const probe = document.createElement('audio');
    probe.volume = 0.5;
    return probe.volume === 0.5;
  } catch {
    return false;
  }
}
