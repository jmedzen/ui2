import { fetchUpstream } from './upstream';
import { workersEnv, type D1Database, type R2Bucket, type R2ObjectBody, type R2ObjectInfo } from './platform';

/**
 * Media cache for the Cloudflare Workers build: R2 for the bytes, D1 for the
 * index (size and last access), replacing `serverMediaCache.ts`'s disk cache.
 *
 * Design constraints of the Workers Free plan shape it:
 *
 * - 10 ms CPU per request. Bytes never pass through JavaScript: cache hits
 *   stream the R2 body as is, and fills hand the upstream body to R2 directly
 *   (wrapped in a FixedLengthStream, which workerd pipes natively).
 * - R2's free tier is 10 GB, so the default budget is 2 GiB (owner's choice) with LRU eviction.
 * - D1 writes are metered, so a hit refreshes `last_access` at most once per
 *   TOUCH_INTERVAL_S instead of on every Range request a player makes.
 */

export const DEFAULT_MAX_BYTES = 2 * 1024 ** 3;
export const DEFAULT_MAX_FILE_BYTES = 200 * 1024 ** 2;
const TOUCH_INTERVAL_S = 3600;
const EVICT_BATCH = 50;

export interface WorkersMediaCache {
  bucket: R2Bucket;
  db: D1Database | null;
  maxBytes: number;
  maxFileBytes: number;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number.parseInt((raw ?? '').trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** The cache for this request, or null when unbound or switched off. */
export function workersMediaCache(): WorkersMediaCache | null {
  const env = workersEnv();
  if (!env?.MEDIA) return null;
  if ((env.MEDIA_CACHE ?? '').trim().toLowerCase() === 'off') return null;
  return {
    bucket: env.MEDIA,
    db: env.DB ?? null,
    maxBytes: positiveInt(env.MEDIA_CACHE_MAX_BYTES, DEFAULT_MAX_BYTES),
    maxFileBytes: positiveInt(env.MEDIA_CACHE_MAX_FILE_BYTES, DEFAULT_MAX_FILE_BYTES)
  };
}

/** R2 key for a cache file name produced by `getCacheFilePath` (hash + ext). */
export function mediaKey(cacheFilePath: string): string {
  const name = cacheFilePath.split(/[\\/]/).pop() || cacheFilePath;
  return `media/${name}`;
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

export async function lookupMedia(cache: WorkersMediaCache, key: string): Promise<R2ObjectInfo | null> {
  return cache.bucket.head(key);
}

export async function readMedia(
  cache: WorkersMediaCache,
  key: string,
  range?: { start: number; end: number }
): Promise<R2ObjectBody | null> {
  return cache.bucket.get(
    key,
    range ? { range: { offset: range.start, length: range.end - range.start + 1 } } : undefined
  );
}

/** Marks an entry as recently used, at most once per hour per entry. */
export async function touchMedia(cache: WorkersMediaCache, key: string, now = nowSeconds()): Promise<void> {
  if (!cache.db) return;
  await cache.db
    .prepare('UPDATE media_cache SET last_access = ?1 WHERE key = ?2 AND last_access < ?3')
    .bind(now, key, now - TOUCH_INTERVAL_S)
    .run();
}

/**
 * Deletes least recently used entries until the indexed total fits the budget.
 * Returns the number of objects removed.
 */
export async function evictMedia(cache: WorkersMediaCache): Promise<number> {
  const db = cache.db;
  if (!db) return 0;
  const totalRow = await db.prepare('SELECT COALESCE(SUM(size), 0) AS total FROM media_cache').first<{ total: number }>();
  let total = totalRow?.total ?? 0;
  let removed = 0;

  while (total > cache.maxBytes) {
    const { results } = await db
      .prepare('SELECT key, size FROM media_cache ORDER BY last_access ASC, created_at ASC LIMIT ?1')
      .bind(EVICT_BATCH)
      .all<{ key: string; size: number }>();
    if (results.length === 0) break;

    const victims: { key: string; size: number }[] = [];
    for (const row of results) {
      if (total <= cache.maxBytes) break;
      victims.push(row);
      total -= row.size;
    }
    await cache.bucket.delete(victims.map((v) => v.key));
    await db.batch(victims.map((v) => db.prepare('DELETE FROM media_cache WHERE key = ?1').bind(v.key)));
    removed += victims.length;
  }
  return removed;
}

/**
 * Usage of the cache for the admin panel: indexed bytes and file count from
 * D1 against the configured budget. One aggregate query.
 */
export async function workersCacheStats(
  cache: WorkersMediaCache
): Promise<{ currentBytes: number; maxBytes: number; fileCount: number; maxGb: number }> {
  let currentBytes = 0;
  let fileCount = 0;
  if (cache.db) {
    const row = await cache.db
      .prepare('SELECT COALESCE(SUM(size), 0) AS total, COUNT(*) AS files FROM media_cache')
      .first<{ total: number; files: number }>();
    currentBytes = Number(row?.total ?? 0);
    fileCount = Number(row?.files ?? 0);
  }
  return {
    currentBytes,
    maxBytes: cache.maxBytes,
    fileCount,
    maxGb: Math.round((cache.maxBytes / 1024 ** 3) * 100) / 100
  };
}

/** Fills already running in this isolate, so repeated misses start one fill. */
const inFlight = new Set<string>();

export function isFillInFlight(key: string): boolean {
  return inFlight.has(key);
}

export type FillResult =
  | { stored: true; size: number }
  | { stored: false; reason: 'in-flight' | 'status' | 'content-type' | 'no-length' | 'encoded' | 'too-large' | 'short-write' };

/**
 * Downloads the whole asset from upstream into R2 and indexes it.
 *
 * Only a plain 200 with a declared, acceptable length is stored: the length is
 * what lets R2 accept a stream, and what proves the stored object is complete.
 */
export async function fillMedia(
  cache: WorkersMediaCache,
  key: string,
  targetUrl: string,
  options: {
    headers: Record<string, string>;
    rejectContentType: (contentType: string) => boolean;
  }
): Promise<FillResult> {
  if (inFlight.has(key)) return { stored: false, reason: 'in-flight' };
  inFlight.add(key);
  try {
    const headers = { ...options.headers };
    delete headers.Range;
    delete headers.range;
    const res = await fetchUpstream(targetUrl, { headers, idleGuard: false });

    const skip = async (reason: Exclude<FillResult, { stored: true }>['reason']): Promise<FillResult> => {
      await res.body?.cancel().catch(() => {});
      return { stored: false, reason };
    };

    if (res.status !== 200 || !res.body) return skip('status');
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (options.rejectContentType(contentType)) return skip('content-type');
    const encoding = (res.headers.get('content-encoding') || '').toLowerCase();
    if (encoding && encoding !== 'identity') return skip('encoded');
    const length = Number.parseInt(res.headers.get('content-length') || '', 10);
    if (!Number.isFinite(length) || length <= 0) return skip('no-length');
    if (length > cache.maxFileBytes) return skip('too-large');

    const info = await cache.bucket.put(key, withKnownLength(res.body, length), {
      httpMetadata: contentType ? { contentType } : undefined
    });
    if (!info || info.size !== length) {
      await cache.bucket.delete(key).catch(() => {});
      return { stored: false, reason: 'short-write' };
    }

    if (cache.db) {
      const now = nowSeconds();
      await cache.db
        .prepare(
          'INSERT OR REPLACE INTO media_cache (key, url, size, content_type, created_at, last_access) VALUES (?1, ?2, ?3, ?4, ?5, ?5)'
        )
        .bind(key, targetUrl, length, contentType || null, now)
        .run();
      await evictMedia(cache);
    }
    return { stored: true, size: length };
  } finally {
    inFlight.delete(key);
  }
}

/**
 * R2 accepts a stream only when its length is known. workerd's
 * FixedLengthStream declares it (and errors if the body turns out shorter or
 * longer); elsewhere, such as in tests, the body is passed through.
 */
function withKnownLength(body: ReadableStream<Uint8Array>, length: number): ReadableStream<Uint8Array> {
  const FixedLengthStream = (globalThis as {
    FixedLengthStream?: new (length: number) => TransformStream<Uint8Array, Uint8Array>;
  }).FixedLengthStream;
  if (!FixedLengthStream) return body;
  const fixed = new FixedLengthStream(length);
  body.pipeTo(fixed.writable).catch(() => {});
  return fixed.readable;
}
