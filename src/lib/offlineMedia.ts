/**
 * Episodes saved for offline listening (learning audit item 11).
 *
 * The service worker (`public/sw.js`) answers media requests from the
 * `fayun-media-v2` cache, cutting Range replies from a complete copy. It
 * already keeps episodes that were played; this module lets the reader save
 * the next few on purpose (「下載接下來 3 集」), shows which are saved, and
 * reports and clears the space they use. The page writes to the same cache
 * the worker reads, under the same absolute proxy URL the player requests.
 */
import { cleanMediaPath } from './speedTester';

export const MEDIA_CACHE = 'fayun-media-v2';
/** Same bound as the worker's trim. */
const MEDIA_CACHE_MAX_ENTRIES = 60;
const MAX_DOWNLOAD_BYTES = 150 * 1024 * 1024;

function hasCaches(): boolean {
  return typeof window !== 'undefined' && 'caches' in window;
}

/** The URL the player requests for an episode through the site's proxy. */
export function proxyMediaUrl(pathOrUrl: string): string {
  const path = cleanMediaPath(pathOrUrl);
  const relative = `/api/proxy?path=${encodeURIComponent(path)}`;
  if (typeof window === 'undefined') return relative;
  return new URL(relative, window.location.href).href;
}

/* ------------------------------------------------------------------ *
 * Which URLs are saved (a small store for the episode list)
 * ------------------------------------------------------------------ */

const listeners = new Set<() => void>();
let saved: ReadonlySet<string> = new Set();
const EMPTY: ReadonlySet<string> = new Set();
let loaded = false;

export async function refreshOfflineMedia(): Promise<void> {
  if (!hasCaches()) return;
  try {
    const cache = await caches.open(MEDIA_CACHE);
    const keys = await cache.keys();
    saved = new Set(keys.map((r) => r.url));
  } catch {
    saved = new Set();
  }
  loaded = true;
  listeners.forEach((l) => l());
}

export function subscribeOfflineMedia(listener: () => void): () => void {
  listeners.add(listener);
  if (!loaded) void refreshOfflineMedia();
  return () => listeners.delete(listener);
}

export function getOfflineMediaSnapshot(): ReadonlySet<string> {
  return saved;
}

export function getOfflineMediaServerSnapshot(): ReadonlySet<string> {
  return EMPTY;
}

export function isSavedOffline(pathOrUrl: string, set: ReadonlySet<string> = saved): boolean {
  return set.has(proxyMediaUrl(pathOrUrl));
}

/** True when the episode can be played from this device without a network. */
export async function isMediaCached(pathOrUrl: string): Promise<boolean> {
  if (!hasCaches()) return false;
  try {
    const cache = await caches.open(MEDIA_CACHE);
    return Boolean(await cache.match(proxyMediaUrl(pathOrUrl), { ignoreVary: true }));
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ *
 * Saving, usage and clearing
 * ------------------------------------------------------------------ */

async function trim(cache: Cache): Promise<void> {
  const keys = await cache.keys();
  if (keys.length <= MEDIA_CACHE_MAX_ENTRIES) return;
  for (const request of keys.slice(0, keys.length - MEDIA_CACHE_MAX_ENTRIES)) await cache.delete(request);
}

/**
 * Saves episodes one at a time. Already saved ones are skipped. Reports
 * progress after each; resolves with how many are now saved.
 */
export async function saveForOffline(
  paths: readonly string[],
  onProgress?: (done: number, total: number) => void
): Promise<{ saved: number; failed: number }> {
  if (!hasCaches()) return { saved: 0, failed: paths.length };
  const cache = await caches.open(MEDIA_CACHE);
  let ok = 0;
  let failed = 0;
  for (let i = 0; i < paths.length; i += 1) {
    const url = proxyMediaUrl(paths[i]);
    try {
      if (await cache.match(url, { ignoreVary: true })) {
        ok += 1;
      } else {
        const response = await fetch(url, { credentials: 'same-origin' });
        const size = Number(response.headers.get('content-length'));
        if (response.status !== 200 || (Number.isFinite(size) && size > MAX_DOWNLOAD_BYTES)) {
          failed += 1;
        } else {
          await cache.put(url, response);
          ok += 1;
        }
      }
    } catch {
      failed += 1;
    }
    onProgress?.(i + 1, paths.length);
  }
  try {
    await trim(cache);
  } catch {}
  await refreshOfflineMedia();
  return { saved: ok, failed };
}

export interface OfflineUsage {
  episodes: number;
  /** Bytes used by this site's storage, when the browser reports it. */
  bytes: number | null;
}

export async function offlineUsage(): Promise<OfflineUsage> {
  let episodes = 0;
  if (hasCaches()) {
    try {
      episodes = (await (await caches.open(MEDIA_CACHE)).keys()).length;
    } catch {}
  }
  let bytes: number | null = null;
  try {
    const estimate = await navigator.storage?.estimate?.();
    if (estimate && Number.isFinite(estimate.usage)) bytes = estimate.usage ?? null;
  } catch {}
  return { episodes, bytes };
}

export async function clearOfflineMedia(): Promise<void> {
  if (!hasCaches()) return;
  try {
    await caches.delete(MEDIA_CACHE);
  } catch {}
  await refreshOfflineMedia();
}

const noSubscribe = () => () => {};
/** For useSyncExternalStore: whether this browser can save episodes (false on the server). */
export const offlineSupport = {
  subscribe: noSubscribe,
  get: (): boolean => hasCaches(),
  server: (): boolean => false
};
