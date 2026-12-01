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
/** Same bounds as the worker's trim (public/sw.js). */
const MEDIA_CACHE_MAX_ENTRIES = 60;
const MEDIA_CACHE_MAX_BYTES = 2 * 1024 * 1024 * 1024;
export const SAVED_HEADER = 'x-offline-saved';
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

export interface MediaEntry<K> {
  key: K;
  bytes: number;
  saved: boolean;
}

/**
 * Which entries to delete so the cache fits the count and byte budgets
 * (audit M7). Same order as the worker: automatically cached episodes go
 * first, oldest first; saved ones only when nothing else is left.
 */
export function entriesToEvict<K>(
  entries: readonly MediaEntry<K>[],
  maxEntries = MEDIA_CACHE_MAX_ENTRIES,
  maxBytes = MEDIA_CACHE_MAX_BYTES
): K[] {
  let count = entries.length;
  let bytes = entries.reduce((sum, e) => sum + e.bytes, 0);
  const out: K[] = [];
  for (const entry of [...entries.filter((e) => !e.saved), ...entries.filter((e) => e.saved)]) {
    if (count <= maxEntries && bytes <= maxBytes) break;
    out.push(entry.key);
    count -= 1;
    bytes -= entry.bytes;
  }
  return out;
}

async function trim(cache: Cache): Promise<void> {
  const entries: MediaEntry<Request>[] = [];
  for (const request of await cache.keys()) {
    const response = await cache.match(request);
    entries.push({
      key: request,
      bytes: Number(response?.headers.get('content-length')) || 0,
      saved: Boolean(response?.headers.get(SAVED_HEADER))
    });
  }
  for (const request of entriesToEvict(entries)) await cache.delete(request);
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
        // Audit M6: a refused download is cancelled; it used to keep running
        // in the background, and a body without a length was never bounded.
        if (response.status !== 200 || !(size > 0) || size > MAX_DOWNLOAD_BYTES) {
          await response.body?.cancel().catch(() => {});
          failed += 1;
        } else {
          // Marked as saved on purpose, so the worker's trim keeps it longest (audit M7).
          const headers = new Headers(response.headers);
          headers.set(SAVED_HEADER, '1');
          await cache.put(url, new Response(response.body, { status: 200, headers }));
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
