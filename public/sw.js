
/**
 * Service worker for the 玅境法軒 catalog.
 *
 * Scope of caching, and why it is deliberately narrow:
 *
 *  - Every page is the same HTML (the browser reads the URL), so one copy is
 *    kept and answers any page while offline. Navigations are network-first,
 *    so a deploy is never held back. The script and style files that copy
 *    names are kept with it: their names are content hashes, so a stored file
 *    can never be stale, and files the page no longer names are dropped.
 *  - The course catalog (/api/courses) is network-first with one stored copy;
 *    the page no longer carries it inside its JavaScript.
 *  - Episode lists are network-first too, with the last good list as the
 *    offline fallback; without it a downloaded episode could not be reached.
 *  - Media is cached on demand, when the user has already played it. Lectures
 *    are 30–60 minutes each, so a previously listened episode staying available
 *    is the case that actually matters on a commute.
 *  - Media requests are only cached when the response is a complete 200. A 206
 *    partial response must never be stored: replaying a range request from a
 *    truncated body produces silent gaps. Range requests (which media elements
 *    always send) are answered by slicing a complete cached copy; the copy is
 *    fetched once in the background the first time an episode is played.
 */

const SHELL_CACHE = 'fayun-shell-v2';
const STATIC_CACHE = 'fayun-static-v1';
const LIST_CACHE = 'fayun-lists-v1';
const LIST_CACHE_MAX_ENTRIES = 120;
/** Pages of the app; all share one HTML document (next.config.ts rewrites). */
const APP_PAGE = /^\/(?:course\/[^/]+(?:\/ep\/[^/]+)?|dir(?:\/[^/]+){0,3})?$/;
const HASHED_FILE = /\/_next\/static\/[^"'\\\s?]+\.(?:js|css|woff2?)/g;
const CATALOG_CACHE = 'fayun-catalog-v1';
const KEPT_CACHES = [SHELL_CACHE, STATIC_CACHE, LIST_CACHE, CATALOG_CACHE];
const MEDIA_CACHE = 'fayun-media-v2';
const MEDIA_CACHE_MAX_ENTRIES = 60;
/** Only media that has been fully fetched is worth keeping. */
const CACHEABLE_MEDIA = /\.(mp3|m4a|aac|ogg|wav|mp4|m4v|webm|pdf)$/i;
/**
 * Media a range request may trigger a full background download for. Video is
 * excluded: a lecture video is hundreds of MB, too much to duplicate silently.
 */
const FILLABLE_MEDIA = /\.(mp3|m4a|aac|ogg|wav|pdf)$/i;
/** Never fill files bigger than this (a 60-minute 128 kbps MP3 is ~58 MB). */
const MEDIA_FILL_MAX_BYTES = 150 * 1024 * 1024;
const MEDIA_FILL_MAX_CONCURRENT = 1;

self.addEventListener('install', (event) => {
  // Take over as soon as the new worker is ready; there is no offline-first
  // shell to keep consistent, so waiting would only delay fixes.
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => !KEPT_CACHES.includes(key) && key !== MEDIA_CACHE)
          .map((key) => caches.delete(key))
      );
      await self.clients.claim();
      // The first visit loads before this worker controls the page, so its
      // navigation is never seen here; fetch the page once to be ready.
      await fetch('/').then(savePage).catch(() => {});
      // The page has just downloaded the catalog, so this reads the browser's
      // stored copy rather than the network.
      await fetch('/api/courses', { cache: 'force-cache' }).then(saveCatalog).catch(() => {});
    })()
  );
});

/** Byte budget for saved episodes (audit M7): 60 entries alone allowed ~9 GB. */
const MEDIA_CACHE_MAX_BYTES = 2 * 1024 * 1024 * 1024;
/** Header the page adds to episodes the reader saved on purpose (offlineMedia.ts). */
const SAVED_HEADER = 'x-offline-saved';
/**
 * Keeps the media cache within MEDIA_CACHE_MAX_ENTRIES and MEDIA_CACHE_MAX_BYTES
 * (audit M7). Episodes cached automatically while listening go first, oldest
 * first; episodes the reader downloaded on purpose (「下載接下來 3 集」) go only
 * when nothing else is left. Sizes come from the stored Content-Length.
 */
async function trimMediaCache() {
  const cache = await caches.open(MEDIA_CACHE);
  const keys = await cache.keys();
  const entries = [];
  for (const request of keys) {
    const response = await cache.match(request);
    entries.push({
      request,
      bytes: Number(response && response.headers.get('content-length')) || 0,
      saved: Boolean(response && response.headers.get(SAVED_HEADER))
    });
  }
  let count = entries.length;
  let bytes = entries.reduce((sum, e) => sum + e.bytes, 0);
  // Cache API preserves insertion order, so the oldest entries come first.
  const order = [...entries.filter((e) => !e.saved), ...entries.filter((e) => e.saved)];
  for (const entry of order) {
    if (count <= MEDIA_CACHE_MAX_ENTRIES && bytes <= MEDIA_CACHE_MAX_BYTES) break;
    await cache.delete(entry.request);
    count -= 1;
    bytes -= entry.bytes;
  }
}

/**
 * Stores the page and the hashed files it names, then drops stored files that
 * neither the page nor a loaded chunk list uses any more.
 */
async function savePage(response) {
  if (!response || !response.ok || response.type !== 'basic' || response.redirected) return;
  const html = await response.clone().text();
  const files = [...new Set(html.match(HASHED_FILE) || [])];
  const statics = await caches.open(STATIC_CACHE);
  const shell = await caches.open(SHELL_CACHE);
  const previous = await shell.match('/');
  const isNewBuild = !previous || (await previous.text()) !== html;
  for (const file of files) {
    if (await statics.match(file)) continue;
    const res = await fetch(file);
    // Without its files the page is useless offline: keep the previous pair.
    if (!res.ok) return;
    await statics.put(file, res);
  }
  await shell.put('/', response);
  if (!isNewBuild || !previous) return;
  // Files loaded on demand (the PDF reader) are not in the HTML; they are
  // stored again the next time they are used.
  for (const request of await statics.keys()) {
    if (!files.includes(new URL(request.url).pathname)) await statics.delete(request);
  }
}

/** Network-first for pages, falling back to the stored page while offline. */
async function handleNavigation(event) {
  try {
    const response = await fetch(event.request);
    // Copied before the response is handed to the page: once the page reads
    // it, clone() throws, which left this cache empty (audit 2026-12-22, B1).
    if (response.ok) event.waitUntil(savePage(response.clone()).catch(() => {}));
    return response;
  } catch (error) {
    const page = await (await caches.open(SHELL_CACHE)).match('/');
    if (page) return page;
    throw error;
  }
}

/** Cache-first for content-hashed build files. */
async function handleStatic(event) {
  const cache = await caches.open(STATIC_CACHE);
  const path = new URL(event.request.url).pathname;
  const cached = await cache.match(path);
  if (cached) return cached;
  const response = await fetch(event.request);
  if (response.status === 200) event.waitUntil(cache.put(path, response.clone()).catch(() => {}));
  return response;
}

/** Keeps one copy of the catalog; an unchanged one (~900 KB) is not rewritten. */
async function saveCatalog(response) {
  if (response.status !== 200) return;
  const cache = await caches.open(CATALOG_CACHE);
  const stored = await cache.match('/api/courses');
  const etag = response.headers.get('etag');
  if (stored && etag && stored.headers.get('etag') === etag) return;
  await cache.put('/api/courses', response);
}

/** Network-first for the catalog, with the stored copy when that fails. */
async function handleCatalog(event) {
  let response = null;
  let failure = null;
  try {
    response = await fetch(event.request);
  } catch (error) {
    failure = error;
  }
  if (response && response.status === 200) {
    event.waitUntil(saveCatalog(response.clone()).catch(() => {}));
    return response;
  }
  const stored = await (await caches.open(CATALOG_CACHE)).match('/api/courses');
  if (stored) return stored;
  if (response) return response;
  throw failure;
}

/**
 * Directory listings (POST /api/list-files): network-first, and the last good
 * answer when the network or fayun.org is down. The Cache API stores only GET
 * requests, so the folder name becomes a synthetic address.
 */
async function handleListing(event) {
  let key = null;
  try {
    const { src } = await event.request.clone().json();
    if (typeof src === 'string') key = `/__listing?src=${encodeURIComponent(src)}`;
  } catch {}
  const cache = await caches.open(LIST_CACHE);
  let response = null;
  let failure = null;
  try {
    response = await fetch(event.request);
  } catch (error) {
    failure = error;
  }
  if (response && response.status === 200) {
    const copy = response.clone();
    if (key) {
      event.waitUntil(
        (async () => {
          // Re-put, so a folder in use moves to the newest end before the trim.
          await cache.delete(key);
          await cache.put(key, copy);
          const keys = await cache.keys();
          for (const old of keys.slice(0, Math.max(0, keys.length - LIST_CACHE_MAX_ENTRIES))) await cache.delete(old);
        })().catch(() => {})
      );
    }
    return response;
  }
  // A 4xx is an answer (no such folder); only a failure falls back.
  if (!response || response.status >= 500 || response.status === 429) {
    const saved = key && (await cache.match(key));
    if (saved) return saved;
  }
  if (response) return response;
  throw failure;
}

/**
 * Cache-first for media, with a network fill (non-range requests).
 *
 * Cache-first is correct here: a media URL is content-addressed by the file it
 * names, and the upstream archive does not rewrite an episode in place.
 */
async function handleMedia(event) {
  const cache = await caches.open(MEDIA_CACHE);
  const cached = await cache.match(event.request.url, { ignoreVary: true });
  if (cached) return cached;

  const response = await fetch(event.request);
  // `response.status === 200` excludes 206 range replies, and `response.ok`
  // alone is not enough because 206 is also "ok".
  if (response.status === 200) {
    cache.put(event.request.url, response.clone()).then(trimMediaCache).catch(() => {});
  }
  return response;
}

/**
 * Parses a single `bytes=` range against a known size.
 * Returns {start,end}, 'unsatisfiable', or null (absent / multi-range / junk).
 */
function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(header || '').trim());
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (rawStart === '' && rawEnd === '') return null;
  if (rawStart === '') {
    const suffix = Number(rawEnd);
    if (!(suffix > 0) || size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(rawStart);
  if (start >= size) return 'unsatisfiable';
  const end = rawEnd === '' ? size - 1 : Math.min(Number(rawEnd), size - 1);
  if (end < start) return null;
  return { start, end };
}

/**
 * The last episode's body, kept while it is being played (audit M4).
 *
 * A media element sends many Range requests (start, seeks, buffering), and
 * each one used to read the whole cached file into a new Blob; on iOS that is
 * tens of MB per request. One Blob per URL is reused, and released after a
 * minute without requests.
 */
let blobMemo = null;
const BLOB_MEMO_IDLE_MS = 60 * 1000;

async function cachedBlob(url, cached) {
  if (blobMemo && blobMemo.url === url) {
    clearTimeout(blobMemo.timer);
  } else {
    if (blobMemo) clearTimeout(blobMemo.timer);
    blobMemo = { url, blob: await cached.blob(), timer: null };
  }
  const memo = blobMemo;
  memo.timer = setTimeout(() => {
    if (blobMemo === memo) blobMemo = null;
  }, BLOB_MEMO_IDLE_MS);
  return memo.blob;
}

/** Builds the 206 (or 416) a media element expects, from a cached full body. */
async function rangeFromCached(cached, rangeHeader, url) {
  const blob = url ? await cachedBlob(url, cached) : await cached.blob();
  const size = blob.size;
  const type = cached.headers.get('content-type') || 'application/octet-stream';
  const range = parseRange(rangeHeader, size);
  if (range === 'unsatisfiable') {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
  }
  if (!range) {
    return new Response(blob, {
      status: 200,
      headers: { 'Content-Type': type, 'Content-Length': String(size), 'Accept-Ranges': 'bytes' }
    });
  }
  return new Response(blob.slice(range.start, range.end + 1), {
    status: 206,
    headers: {
      'Content-Type': type,
      'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
      'Content-Length': String(range.end - range.start + 1),
      'Accept-Ranges': 'bytes'
    }
  });
}

/** URLs currently being downloaded in full for the offline cache. */
const fillsInFlight = new Set();

/** True when the user asked the browser to conserve data. */
function saveDataRequested() {
  try {
    return Boolean(self.navigator && self.navigator.connection && self.navigator.connection.saveData);
  } catch {
    return false;
  }
}

/** Total entity size from a `Content-Range: bytes a-b/total` header, or NaN. */
function totalFromContentRange(value) {
  const m = /\/(\d+)\s*$/.exec(String(value || ''));
  return m ? Number(m[1]) : NaN;
}

/**
 * Downloads one complete copy (no Range) and stores it if it is a full 200.
 *
 * This is the half that was missing: media elements ALWAYS send `Range`, so the
 * old worker passed every audio request straight through and the "listen again
 * offline" cache never received a single lecture. One fill runs at a time, only
 * for bounded audio/PDF sizes, and never under Save-Data.
 */
async function fillMediaCache(url) {
  if (fillsInFlight.has(url) || fillsInFlight.size >= MEDIA_FILL_MAX_CONCURRENT) return;
  fillsInFlight.add(url);
  try {
    const response = await fetch(url, { credentials: 'same-origin' });
    if (response.status !== 200) return;
    const cache = await caches.open(MEDIA_CACHE);
    await cache.put(url, response);
    await trimMediaCache();
  } catch {
    // Offline or quota exceeded: the next play simply tries again.
  } finally {
    fillsInFlight.delete(url);
  }
}

/** Range requests: serve from a cached full copy, otherwise network + background fill. */
async function handleRangedMedia(event, fillable) {
  const request = event.request;
  const cache = await caches.open(MEDIA_CACHE);
  const cached = await cache.match(request.url, { ignoreVary: true });
  if (cached) return rangeFromCached(cached, request.headers.get('range'), request.url);

  const response = await fetch(request);
  if (fillable && !saveDataRequested() && (response.status === 206 || response.status === 200)) {
    const total =
      response.status === 206
        ? totalFromContentRange(response.headers.get('content-range'))
        : Number(response.headers.get('content-length'));
    if (Number.isFinite(total) && total > 0 && total <= MEDIA_FILL_MAX_BYTES) {
      event.waitUntil(fillMediaCache(request.url));
    }
  }
  return response;
}

/**
 * The media file a request names, for both direct paths and proxy URLs.
 *
 * Audio and video go through `/api/proxy?path=…`; only PDFs use `?url=`. The
 * old check looked at `url` alone, so no audio request was ever recognised.
 */
function mediaNameFor(url) {
  if (url.pathname === '/api/proxy') {
    if (url.searchParams.get('action')) return '';
    const inner = url.searchParams.get('path') || url.searchParams.get('url') || '';
    return inner.split(/[?#]/)[0];
  }
  return url.pathname;
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method === 'POST' && request.url === `${self.location.origin}/api/list-files`) {
    event.respondWith(handleListing(event));
    return;
  }
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  // Only same-origin traffic: proxying third-party requests through this worker
  // would cache content this site does not control.
  if (url.origin !== self.location.origin) return;

  // Never intercept the maintenance/admin surface — it must always be live.
  if (url.pathname.startsWith('/api/admin/') || url.pathname.startsWith('/api/scan') || url.pathname.startsWith('/api/health-check')) {
    return;
  }

  if (request.mode === 'navigate') {
    // Files opened in a tab, and the Access sign-in, are not app pages.
    if (!APP_PAGE.test(url.pathname)) return;
    event.respondWith(handleNavigation(event));
    return;
  }

  if (url.pathname === '/api/courses') {
    event.respondWith(handleCatalog(event));
    return;
  }

  if (url.pathname.startsWith('/_next/static/')) {
    event.respondWith(handleStatic(event));
    return;
  }

  const name = mediaNameFor(url);
  if (!CACHEABLE_MEDIA.test(name)) return;

  if (request.headers.get('range')) {
    // A stored 206 would replay with silent gaps, so partial responses are never
    // put; ranges are cut from a complete cached copy instead.
    event.respondWith(handleRangedMedia(event, FILLABLE_MEDIA.test(name)));
    return;
  }
  event.respondWith(handleMedia(event));
});
