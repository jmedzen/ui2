/**
 * Per-IP rate limit for /api/* in the Worker itself (audit S4, Free plan).
 *
 * Two layers, neither of which uses D1 or any quota:
 * - Every /api/* request is counted in this isolate's memory (10 s window).
 *   Cheap, but each isolate counts on its own, so a flood spread across many
 *   isolates gets through more often than the limit says.
 * - POST requests (stats, admin writes) and /api/sync (its own, tighter bucket) are also
 *   counted per minute and per hour in the data centre's Cache API, which the isolates
 *   there share. Cache reads and writes are free but not atomic, so
 *   concurrent requests can undercount; it is a brake, not an exact meter.
 *
 * A refused request still ran the Worker, so it still counts toward the
 * 100k requests a day. Only a Cloudflare WAF rule stops requests before the
 * Worker; this limit protects D1, R2 and fayun.org behind it.
 */

export const MEMORY_WINDOW_MS = 10_000;
/** Generous: seeking audio and pdf.js loading a large handout both send many Range requests. */
export const MEMORY_LIMIT_GET = 300;
export const EDGE_WINDOW_S = 60;
export const EDGE_HOUR_S = 3600;
/**
 * /api/sync: a sync is a pull and a push (one more pair on a version
 * conflict). A device syncs on open, on return to the tab, when hidden, and
 * at most every 5 minutes while it has changes (return-to-tab syncs at most
 * every 2 minutes): about 24-30 calls an hour when listening all hour, under
 * the owner's 40 an hour. The owner asked for a tight limit, so several devices
 * behind one router syncing at the same moment may see 「稍後再試」 and catch
 * up on the next round.
 */
export const MEMORY_LIMIT_SYNC = 2;
export const EDGE_LIMIT_SYNC = 4;
export const HOUR_LIMIT_SYNC = 40;
/** Other writes (usage stats, admin): stats send one event per visit or action. */
export const MEMORY_LIMIT_WRITE = 5;
export const EDGE_LIMIT_WRITE = 8;
export const HOUR_LIMIT_WRITE = 80;
const MEMORY_MAX_KEYS = 5_000;
/** Read-only lookup sent as POST; counted with GETs, not writes. */
export const LIST_FILES_PATH = '/api/list-files';
const EDGE_KEY_ORIGIN = 'https://ratelimit.internal';

interface Bucket {
  start: number;
  count: number;
}

const buckets = new Map<string, Bucket>();

/** Test hook: forget every in-memory count. */
export function resetApiRateLimit(): void {
  buckets.clear();
}

function countInMemory(key: string, now: number): number {
  let bucket = buckets.get(key);
  if (!bucket || now - bucket.start >= MEMORY_WINDOW_MS) {
    if (!bucket && buckets.size >= MEMORY_MAX_KEYS) {
      // Bounded so the limiter cannot itself leak memory under a spread-out flood.
      for (const [k, b] of buckets) if (now - b.start >= MEMORY_WINDOW_MS) buckets.delete(k);
      if (buckets.size >= MEMORY_MAX_KEYS) buckets.clear();
    }
    bucket = { start: now, count: 0 };
    buckets.set(key, bucket);
  }
  bucket.count += 1;
  return bucket.count;
}

interface EdgeCache {
  match(request: Request | string): Promise<Response | undefined>;
  put(request: Request | string, response: Response): Promise<void>;
}

function defaultEdgeCache(): EdgeCache | null {
  const c = (globalThis as { caches?: { default?: EdgeCache } }).caches;
  return c?.default ?? null;
}

async function countAtEdge(cache: EdgeCache, id: string, now: number, windowS: number): Promise<number> {
  const window = Math.floor(now / 1000 / windowS);
  const key = `${EDGE_KEY_ORIGIN}/${windowS}/${encodeURIComponent(id)}/${window}`;
  const hit = await cache.match(key);
  const count = (hit ? Number(await hit.text()) || 0 : 0) + 1;
  await cache.put(
    key,
    new Response(String(count), { headers: { 'Cache-Control': `max-age=${windowS * 2}`, 'Content-Type': 'text/plain' } })
  );
  return count;
}

/** Seconds until the current window of this length ends. */
function untilWindowEnd(now: number, windowS: number): number {
  return Math.max(1, windowS - Math.floor((now / 1000) % windowS));
}

function tooMany(retryAfterS: number): Response {
  return new Response(JSON.stringify({ error: '請求太頻繁，請稍後再試。', code: 'RATE_LIMITED' }), {
    status: 429,
    headers: { 'Content-Type': 'application/json', 'Retry-After': String(retryAfterS), 'Cache-Control': 'no-store' }
  });
}

/**
 * Returns a 429 response when this caller is over the limit, otherwise null.
 * Only /api/* requests that carry Cloudflare's CF-Connecting-IP are counted.
 */
export async function apiRateLimit(
  request: Request,
  options: { now?: number; edgeCache?: EdgeCache | null } = {}
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/api/')) return null;
  const ip = (request.headers.get('cf-connecting-ip') || '').trim();
  if (!ip) return null;
  const now = options.now ?? Date.now();
  // POST /api/list-files is a read (a directory lookup sent as POST for its
  // JSON body). Counting it as a write let a single course page, which probes
  // several folders at once, exceed 5 writes per 10 s and 80 per hour, so the
  // lists failed with 「無法連線」 and stayed failed for up to an hour. It has
  // its own per-client budget for upstream lookups (workersFastPath listBudget).
  const write =
    request.method !== 'GET' &&
    request.method !== 'HEAD' &&
    request.method !== 'OPTIONS' &&
    !(request.method === 'POST' && url.pathname === LIST_FILES_PATH);

  const sync = url.pathname === '/api/sync';
  const kind = sync ? 's' : write ? 'w' : 'r';
  const memoryLimit = sync ? MEMORY_LIMIT_SYNC : write ? MEMORY_LIMIT_WRITE : MEMORY_LIMIT_GET;
  if (countInMemory(`${kind}:${ip}`, now) > memoryLimit) return tooMany(Math.ceil(MEMORY_WINDOW_MS / 1000));

  if (write || sync) {
    const cache = options.edgeCache === undefined ? defaultEdgeCache() : options.edgeCache;
    if (cache) {
      try {
        const id = `${kind}:${ip}`;
        if ((await countAtEdge(cache, id, now, EDGE_WINDOW_S)) > (sync ? EDGE_LIMIT_SYNC : EDGE_LIMIT_WRITE)) {
          return tooMany(untilWindowEnd(now, EDGE_WINDOW_S));
        }
        if ((await countAtEdge(cache, id, now, EDGE_HOUR_S)) > (sync ? HOUR_LIMIT_SYNC : HOUR_LIMIT_WRITE)) {
          return tooMany(untilWindowEnd(now, EDGE_HOUR_S));
        }
      } catch {
        // The cache is a best-effort brake; never fail a request because of it.
      }
    }
  }
  return null;
}
