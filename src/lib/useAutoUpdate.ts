'use client';

import { useEffect, useRef } from 'react';

import packageInfo from '../../package.json';
import {
  FETCH_TIMEOUT_MS,
  RELOAD_RECORD_KEY,
  TICK_MS,
  VERSION_URL,
  busyReason,
  isNewVersion,
  parseReloadRecord,
  parseVersionFile,
  reloadAllowed,
  shouldCheck,
  type ActivitySnapshot
} from './autoUpdate';

/** Input that means the reader is using the page. `scroll` is caught in capture, since it does not bubble. */
const ACTIVITY_EVENTS = ['keydown', 'pointerdown', 'touchstart', 'wheel', 'scroll', 'input'] as const;

const DIALOG_SELECTOR = '[role="dialog"], [aria-modal="true"], dialog[open]';
const PDF_SELECTOR = '.pdf-canvas-scroll, .pdf-viewer-card.fullscreen-mode';
const TEXT_FIELD_SELECTOR = 'textarea, input:not([type]), input[type="text"], input[type="search"], [contenteditable="true"]';

function isShown(el: Element): boolean {
  return el.getClientRects().length > 0;
}

function anyShown(selector: string): boolean {
  return Array.from(document.querySelectorAll(selector)).some(isShown);
}

function isTextField(el: Element | null): boolean {
  if (!el) return false;
  return el.matches(TEXT_FIELD_SELECTOR) || el.tagName === 'SELECT';
}

/** A shown text field that holds text the reader typed (a note, a search). */
function textFieldHoldsText(): boolean {
  return Array.from(document.querySelectorAll<HTMLElement>(TEXT_FIELD_SELECTOR)).some((el) => {
    if (!isShown(el)) return false;
    const value = 'value' in el ? String((el as HTMLInputElement).value) : el.textContent || '';
    return value.trim() !== '';
  });
}

function snapshot(audioPlaying: boolean, videoPlaying: boolean): ActivitySnapshot {
  const doc = document as Document & { webkitFullscreenElement?: Element | null };
  return {
    audioPlaying,
    videoPlaying,
    mediaElementPlaying: Array.from(document.querySelectorAll<HTMLMediaElement>('audio, video')).some(
      (m) => !m.paused && !m.ended
    ),
    dialogOpen: anyShown(DIALOG_SELECTOR),
    pdfVisible: anyShown(PDF_SELECTOR),
    editing: isTextField(document.activeElement) || textFieldHoldsText(),
    fullscreen: Boolean(doc.fullscreenElement || doc.webkitFullscreenElement),
    textSelected: String(window.getSelection?.() ?? '').trim() !== '',
    offline: navigator.onLine === false
  };
}

async function fetchDeployedVersion(): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    // A static asset: served without running the Worker (no request quota, no D1).
    const res = await fetch(VERSION_URL, { cache: 'no-store', signal: controller.signal });
    if (!res.ok) return null;
    return parseVersionFile(await res.json());
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reloads an idle page once a new version is deployed (see autoUpdate.ts for
 * the rules). Playback progress is written to localStorage by AudioContext on
 * `pagehide`, which a reload fires, and nothing reloads while media plays.
 */
export function useAutoUpdate(audioPlaying: boolean, videoPlaying: boolean): void {
  const playingRef = useRef({ audio: audioPlaying, video: videoPlaying });
  useEffect(() => {
    playingRef.current = { audio: audioPlaying, video: videoPlaying };
  }, [audioPlaying, videoPlaying]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    // Same rule as the service worker: `next dev` has no version file.
    if (process.env.NODE_ENV !== 'production') return;

    const current = packageInfo.version;
    let lastInputAt = Date.now();
    // The page itself was just loaded, so it is current: the first check waits a full interval.
    let lastCheckAt = Date.now();
    let checking = false;

    const markActive = () => {
      lastInputAt = Date.now();
    };
    // Browsers send synthetic pointer moves when the layout shifts under a
    // resting cursor; only a real change of position counts as use.
    let lastPointer = '';
    const onPointerMove = (event: PointerEvent) => {
      const at = `${event.screenX},${event.screenY}`;
      if (at === lastPointer) return;
      lastPointer = at;
      markActive();
    };
    const onVisibility = () => {
      // Coming back to the tab is use: never reload under the reader's eyes.
      if (!document.hidden) markActive();
    };

    const tick = async () => {
      const now = Date.now();
      if (checking || !shouldCheck(now, lastInputAt, lastCheckAt)) return;
      if (busyReason(snapshot(playingRef.current.audio, playingRef.current.video))) return;
      checking = true;
      lastCheckAt = now;
      try {
        const remote = await fetchDeployedVersion();
        if (!isNewVersion(current, remote)) return;
        // Re-check after the request: the reader may have come back meanwhile.
        if (!shouldCheck(Date.now(), lastInputAt, 0)) return;
        if (busyReason(snapshot(playingRef.current.audio, playingRef.current.video))) {
          lastCheckAt = 0; // try again on the next idle tick
          return;
        }
        let record = null;
        try {
          record = parseReloadRecord(sessionStorage.getItem(RELOAD_RECORD_KEY));
        } catch {
          // sessionStorage blocked: without a loop guard, do not reload.
          return;
        }
        if (!reloadAllowed(record, remote, Date.now())) return;
        try {
          sessionStorage.setItem(RELOAD_RECORD_KEY, JSON.stringify({ target: remote, at: Date.now() }));
        } catch {
          return;
        }
        window.location.reload();
      } finally {
        checking = false;
      }
    };

    for (const type of ACTIVITY_EVENTS) {
      window.addEventListener(type, markActive, { capture: true, passive: true });
    }
    window.addEventListener('pointermove', onPointerMove, { capture: true, passive: true });
    document.addEventListener('visibilitychange', onVisibility);
    const interval = setInterval(() => void tick(), TICK_MS);

    return () => {
      for (const type of ACTIVITY_EVENTS) {
        window.removeEventListener(type, markActive, { capture: true });
      }
      window.removeEventListener('pointermove', onPointerMove, { capture: true });
      document.removeEventListener('visibilitychange', onVisibility);
      clearInterval(interval);
    };
  }, []);
}

export default useAutoUpdate;
