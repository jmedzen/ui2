/**
 * Worker fast paths: the hot API routes answered in worker.ts, before OpenNext.
 *
 * Why (2026-12, Free plan CPU limit hit 1,000+ times a day): a response that
 * goes through OpenNext is copied chunk by chunk from Next's Node-style
 * response into a JavaScript ReadableStream (`cloudflare-node` wrapper:
 * Writable.write → controller.enqueue). Every byte of every audio, video and
 * PDF file the proxy served, and the ~900 KB catalog on every visit, was
 * therefore moved through JavaScript, which costs CPU in proportion to size,
 * on top of Next's routing and the Node middleware for each request. A long
 * lecture streamed from R2 alone can use far more than the 10 ms per request
 * the Free plan allows.
 *
 * Here the R2 object, the upstream response and the cached catalog are handed
 * to `new Response(body)` unchanged, which workerd pipes natively at no CPU
 * cost, and Next is never loaded for these requests.
 *
 * Behaviour matches the Next routes (src/app/api/proxy, courses, list-files),
 * which stay as the fallback and for the Node build. Anything this module does
 * not recognise returns null and goes to OpenNext as before.
 */
import { documentHeaders } from './documentHeaders';
import { fetchUpstream, UpstreamPolicyError, UpstreamTimeoutError } from './upstream';
import { isActiveDocumentType, upstreamRequestHeaders } from './proxyPolicy';
import {
  applySecurityHeaders,
  mediaCacheFileName,
  mediaContentType,
  parseSingleRange,
  resolveProxyTargetUrl
} from './proxyTarget';
import { defaultEdgeCache, serveCatalog } from './workersCatalog';
import { enqueueFill, lookupMedia, mediaCacheFromEnv, readMedia, touchMedia } from './workersMediaCache';
import type { WorkersEnv } from './platform';

export interface FastPathContext {
  waitUntil(promise: Promise<unknown>): void;
}

interface EdgeCache {
  match(request: string): Promise<Response | undefined>;
  put(request: string, response: Response): Promise<void>;
}

export interface FastPathOptions {
  /** Test hook; defaults to `caches.default`. */
  edgeCache?: EdgeCache | null;
  now?: number;
}

/** Returns the response for a fast-path route, or null to let OpenNext handle it. */
export async function workersFastPath(
  request: Request,
  env: WorkersEnv,
  ctx: FastPathContext,
  options: FastPathOptions = {}
): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  if ((request.method === 'GET' || request.method === 'HEAD') && isShellPath(path)) return pageShell(request, url, env);
  if (request.method === 'GET') {
    if (path === '/api/proxy') return proxyGet(request, url, env, ctx, options);
    if (path === '/api/courses') {
      if (!env.DB) return null;
      try {
        const cache = options.edgeCache === undefined ? defaultEdgeCache() : options.edgeCache;
        return await serveCatalog(request, env.DB, cache);
      } catch (error) {
        console.error('[API/Courses] D1 error:', error);
        return json({ error: 'Failed to load course database' }, 500);
      }
    }
  } else if (request.method === 'POST' && path === '/api/list-files') {
    return listFiles(request, options);
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * Page shell
 * ------------------------------------------------------------------ */

/**
 * Every page of the app is the same prerendered HTML (next.config.ts rewrites
 * these paths to `/`); the browser reads the URL and draws the course.
 */
const SHELL_PATH = /^\/(?:course\/[^/]+(?:\/ep\/[^/]+)?|dir(?:\/[^/]+){0,3})?$/;

export function isShellPath(path: string): boolean {
  return SHELL_PATH.test(path);
}

/**
 * Serves the prerendered page from Workers Static Assets. Through OpenNext a
 * page view was the site's most expensive request (Next routing plus the Node
 * middleware, about five times an API call; audit 2026-12-22, P2). `/` itself
 * normally never reaches the Worker: the build stores it as a static
 * index.html (scripts/cf-static-shell.ts). Null (no such asset, as in a build
 * without that step) leaves the page to OpenNext.
 */
async function pageShell(request: Request, url: URL, env: WorkersEnv): Promise<Response | null> {
  // A React Server Components request wants Next's payload, not HTML.
  if (!env.ASSETS || request.headers.has('rsc')) return null;
  let asset: Response;
  try {
    const headers = new Headers();
    const etag = request.headers.get('if-none-match');
    if (etag) headers.set('If-None-Match', etag);
    asset = await env.ASSETS.fetch(new Request(new URL('/', url), { method: request.method, headers }));
  } catch (error) {
    console.error('[Shell] asset fetch failed:', error);
    return null;
  }
  if (asset.status !== 200 && asset.status !== 304) {
    await asset.body?.cancel().catch(() => {});
    return null;
  }
  const headers = new Headers(asset.headers);
  for (const [name, value] of documentHeaders()) headers.set(name, value);
  headers.set('Cache-Control', 'public, max-age=0, must-revalidate');
  return new Response(asset.body, { status: asset.status, headers });
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers }
  });
}

function text(body: string, status: number, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { 'Content-Type': 'text/plain;charset=UTF-8', ...headers } });
}

/* ------------------------------------------------------------------ *
 * Per-client fixed-window budgets (isolate memory, bounded)
 * ------------------------------------------------------------------ */

const MAX_BUCKETS = 5000;
const WINDOW_MS = 60_000;

function makeBudget(limit: number) {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  return {
    take(key: string, now: number): { ok: true } | { ok: false; retryAfter: number } {
      let bucket = buckets.get(key);
      if (!bucket || now >= bucket.resetAt) {
        if (!bucket && buckets.size >= MAX_BUCKETS) {
          for (const [k, b] of buckets) if (now >= b.resetAt) buckets.delete(k);
          if (buckets.size >= MAX_BUCKETS) buckets.clear();
        }
        bucket = { count: 0, resetAt: now + WINDOW_MS };
        buckets.set(key, bucket);
      }
      if (bucket.count >= limit) return { ok: false, retryAfter: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) };
      bucket.count += 1;
      return { ok: true };
    },
    reset() {
      buckets.clear();
    }
  };
}

/** R2 fills queued by plain GETs, per client per minute (same as the route). */
const fillBudget = makeBudget(120);
/** fayun.org list.php lookups (cache misses), per client per minute. */
const listBudget = makeBudget(60);

/** Test hook: forget every in-memory count. */
export function resetFastPathBudgets(): void {
  fillBudget.reset();
  listBudget.reset();
}

function clientKey(request: Request): string {
  return (request.headers.get('cf-connecting-ip') || '').trim() || 'local';
}

/* ------------------------------------------------------------------ *
 * GET /api/proxy
 * ------------------------------------------------------------------ */

async function proxyGet(
  request: Request,
  url: URL,
  env: WorkersEnv,
  ctx: FastPathContext,
  options: FastPathOptions
): Promise<Response | null> {
  const action = url.searchParams.get('action');
  if (action === 'preload') {
    return json({ error: 'Preload must use POST' }, 405, { Allow: 'POST', 'Cache-Control': 'no-store, max-age=0' });
  }
  if (action !== null && action !== 'status' && action !== 'probe') return null;

  const resolved = resolveProxyTargetUrl(url.searchParams);
  if (!resolved.ok) return text(resolved.message, resolved.status);
  const { targetUrl, ext } = resolved;
  const r2 = mediaCacheFromEnv(env);
  const key = `media/${mediaCacheFileName(targetUrl, ext)}`;

  if (action === 'status') {
    const info = r2 ? await lookupMedia(r2, key) : null;
    return json({ isCached: !!info, size: info?.size ?? 0, targetUrl }, 200, { 'Cache-Control': 'no-store' });
  }
  if (action === 'probe') {
    return text('probe-ok', 200, { 'Cache-Control': 'no-store', 'X-Proxy-Speed-Probe': '1' });
  }

  try {
    const contentType = mediaContentType(ext);

    // Cache hit: the R2 body, untouched.
    if (r2) {
      const info = await lookupMedia(r2, key);
      if (info) {
        const fileSize = info.size;
        const parsed = parseSingleRange(request.headers.get('range'), fileSize);
        const resHeaders = new Headers();
        resHeaders.set('Content-Type', contentType);
        resHeaders.set('Accept-Ranges', 'bytes');
        resHeaders.set('X-Proxy-Cache', 'HIT');
        resHeaders.set('Cache-Control', 'public, max-age=86400, s-maxage=86400');
        applySecurityHeaders(resHeaders, contentType);
        if (parsed === 'unsatisfiable') {
          resHeaders.set('Content-Range', `bytes */${fileSize}`);
          return new Response(null, { status: 416, headers: resHeaders });
        }
        const ranged = parsed && parsed.kind === 'ok' ? parsed : null;
        const object = await readMedia(r2, key, ranged ?? undefined);
        // Null: evicted between head and get; fall through to the live proxy.
        if (object) {
          ctx.waitUntil(touchMedia(r2, key).catch((error) => console.error('[Proxy] touch failed:', error)));
          if (ranged) {
            resHeaders.set('Content-Range', `bytes ${ranged.start}-${ranged.end}/${fileSize}`);
            resHeaders.set('Content-Length', String(ranged.end - ranged.start + 1));
            return new Response(object.body, { status: 206, headers: resHeaders });
          }
          resHeaders.set('Content-Length', String(fileSize));
          return new Response(object.body, { status: 200, headers: resHeaders });
        }
      }

    }

    const reqHeaders = upstreamRequestHeaders();
    const range = request.headers.get('range');
    if (range) reqHeaders['Range'] = range;

    let response: Response;
    try {
      // No idle guard on Workers: the upstream body stays a native stream.
      response = await fetchUpstream(targetUrl, { headers: reqHeaders, idleGuard: false });
    } catch (error) {
      if (error instanceof UpstreamPolicyError) {
        console.warn(`[Proxy] Refused upstream redirect for ${key}: ${error.message}`);
        return text('Bad gateway: upstream redirected outside the allowlist', 502, { 'Cache-Control': 'no-store' });
      }
      if (error instanceof UpstreamTimeoutError) {
        return text('Gateway timeout: upstream did not respond', 504, { 'Cache-Control': 'no-store' });
      }
      throw error;
    }

    if (!response.ok && response.status !== 206) {
      await response.body?.cancel().catch(() => {});
      return text(`Remote asset returned ${response.status}: ${response.statusText}`, response.status);
    }

    const rawContentType = (response.headers.get('content-type') || '').toLowerCase();
    // S3: block every active-document type, not just text/html.
    if (isActiveDocumentType(rawContentType)) {
      await response.body?.cancel().catch(() => {});
      return text('Remote asset not found (Returned active document)', 404);
    }

    const resHeaders = new Headers();
    const effectiveType = rawContentType || contentType;
    if (rawContentType) resHeaders.set('Content-Type', rawContentType);
    resHeaders.set('X-Proxy-Cache', 'MISS');
    resHeaders.set('Cache-Control', 'public, max-age=86400, s-maxage=86400');
    applySecurityHeaders(resHeaders, effectiveType, true);
    // The upstream Content-Length is not copied (see the route for why); the
    // runtime frames the body it actually sends.
    const contentRange = response.headers.get('content-range');
    if (contentRange) resHeaders.set('Content-Range', contentRange);
    const acceptRanges = response.headers.get('accept-ranges');
    if (acceptRanges) resHeaders.set('Accept-Ranges', acceptRanges);

    // Miss: queue the file for the cron to copy into R2 (audit M2), within
    // budget. Only now, once the upstream has answered 200/206 with media: a
    // made-up path used to be queued before anything checked it existed,
    // which let anyone fill the queue with junk (audit 2026-12-18, N2).
    if (r2) {
      if (fillBudget.take(clientKey(request), options.now ?? Date.now()).ok) {
        ctx.waitUntil(enqueueFill(r2, key, targetUrl).catch((error) => console.error('[Proxy] enqueue failed:', error)));
      } else {
        console.warn('[Proxy] Cache-miss download budget exhausted; serving without caching.');
      }
    }

    return new Response(response.body, { status: response.status, headers: resHeaders });
  } catch (error) {
    console.error(`[Proxy] Unhandled error for ${key}:`, error);
    return text('Proxy error: upstream request failed', 502);
  }
}

/* ------------------------------------------------------------------ *
 * POST /api/list-files
 * ------------------------------------------------------------------ */

const LIST_ENDPOINT = 'https://www.fayun.org/public/php/list.php';
const LIST_CACHE_ORIGIN = 'https://list-files.cache.internal/';
const LIST_POSITIVE_TTL_S = 60 * 60;
const LIST_NEGATIVE_TTL_S = 10 * 60;
const LIST_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const LIST_MAX_REQUEST_BYTES = 4096;
const LIST_MAX_SRC_LENGTH = 1024;
const LIST_TIMEOUT_MS = 15_000;

/**
 * The isolate-memory LRU of the Next route is replaced by the data centre's
 * Cache API, which every isolate there shares and which serves a hit as a
 * native body. Only a miss parses the upstream JSON (to tell an empty listing
 * from a real one), and it stores the upstream text as is.
 */
async function listFiles(request: Request, options: FastPathOptions): Promise<Response> {
  try {
    const declared = Number(request.headers.get('content-length') || '');
    if (Number.isFinite(declared) && declared > LIST_MAX_REQUEST_BYTES) {
      await request.body?.cancel().catch(() => {});
      return json({ error: 'Request body too large' }, 413);
    }
    let body: unknown;
    try {
      const raw = await request.text();
      if (raw.length > LIST_MAX_REQUEST_BYTES) return json({ error: 'Request body too large' }, 413);
      body = JSON.parse(raw);
    } catch {
      return json({ error: 'Malformed JSON body' }, 400);
    }
    const src = body && typeof body === 'object' ? (body as { src?: unknown }).src : undefined;
    if (!src || typeof src !== 'string') return json({ error: 'Missing or invalid src parameter' }, 400);
    if (src.length > LIST_MAX_SRC_LENGTH) return json({ error: 'src parameter is too long' }, 400);
    if (src.includes('..') || src.includes('\\') || src.includes('\0')) {
      return json({ error: 'Forbidden: Invalid path sequence' }, 400);
    }

    const cache = options.edgeCache === undefined ? defaultEdgeCache() : options.edgeCache;
    const cacheKey = `${LIST_CACHE_ORIGIN}?src=${encodeURIComponent(src)}`;
    if (cache) {
      try {
        const hit = await cache.match(cacheKey);
        if (hit?.body) {
          return new Response(hit.body, {
            status: Number(hit.headers.get('X-Listing-Status')) || 200,
            headers: { 'Content-Type': 'application/json', 'X-Cache-Status': 'HIT', 'Cache-Control': 'public, max-age=3600' }
          });
        }
      } catch {
        /* A cache failure only costs an upstream lookup. */
      }
    }

    const charge = listBudget.take(clientKey(request), options.now ?? Date.now());
    if (!charge.ok) {
      return json({ error: 'Too many directory lookups, please slow down' }, 429, { 'Retry-After': String(charge.retryAfter) });
    }

    let res: Response;
    try {
      res = await fetchUpstream(LIST_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
        body: JSON.stringify({ src }),
        timeoutMs: LIST_TIMEOUT_MS,
        idleTimeoutMs: LIST_TIMEOUT_MS,
        idleGuard: false
      });
    } catch (e) {
      if (e instanceof UpstreamTimeoutError) return json({ error: 'Upstream directory listing timed out' }, 504);
      if (e instanceof UpstreamPolicyError) return json({ error: 'Upstream directory listing redirected off the allowlist' }, 502);
      return json({ error: 'Upstream directory listing failed' }, 502);
    }

    const store = async (payload: string, status: number, ttlS: number) => {
      if (!cache) return;
      try {
        await cache.put(
          cacheKey,
          new Response(payload, {
            headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${ttlS}`, 'X-Listing-Status': String(status) }
          })
        );
      } catch {
        /* Not cached this time. */
      }
    };

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      const errBody = JSON.stringify({ error: `Remote returned ${res.status}` });
      // Negative-cache only client errors; a 5xx is a passing origin problem.
      if (res.status >= 400 && res.status < 500) await store(errBody, res.status, LIST_NEGATIVE_TTL_S);
      return new Response(errBody, { status: res.status, headers: { 'Content-Type': 'application/json' } });
    }

    const length = Number(res.headers.get('content-length') || '');
    if (Number.isFinite(length) && length > LIST_MAX_RESPONSE_BYTES) {
      await res.body?.cancel().catch(() => {});
      return json({ error: 'Upstream directory listing too large' }, 502);
    }
    let payload: string;
    try {
      payload = await res.text();
    } catch {
      return json({ error: 'Failed to read upstream response' }, 502);
    }
    if (payload.length > LIST_MAX_RESPONSE_BYTES) return json({ error: 'Upstream directory listing too large' }, 502);

    let data: { status?: unknown };
    try {
      data = JSON.parse(payload) as { status?: unknown };
    } catch {
      return json({ error: 'Upstream returned malformed JSON' }, 502);
    }
    await store(payload, 200, data && data.status ? LIST_POSITIVE_TTL_S : LIST_NEGATIVE_TTL_S);
    return new Response(payload, {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'X-Cache-Status': 'MISS', 'Cache-Control': 'public, max-age=3600' }
    });
  } catch (error) {
    console.error('[API/ListFiles] Error:', error);
    return json({ error: 'Failed to list files' }, 500);
  }
}
