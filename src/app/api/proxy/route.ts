import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import { Readable } from 'stream';
import { getCacheFilePath, isCached, updateAccessTime, cacheRemoteMedia, fileLooksLikeHtml, invalidateCacheStats, markCacheFileInUse, isDownloadInFlight } from '@/lib/serverMediaCache';
import { authorizePreloadRequest } from '@/lib/serverTasks';
import { clientKeyFor } from '@/lib/clientIp';
import {
  checkUpstreamUrl,
  fetchUpstream,
  UpstreamPolicyError,
  UpstreamTimeoutError
} from '@/lib/upstream';
import { isWorkers, runInBackground } from '@/lib/platform';
import {
  fillMedia,
  isFillInFlight,
  lookupMedia,
  mediaKey,
  readMedia,
  touchMedia,
  workersMediaCache,
  type WorkersMediaCache
} from '@/lib/workersMediaCache';

/* ------------------------------------------------------------------ *
 * S1: rate limiting for the expensive `preload` action
 * ------------------------------------------------------------------ */

/**
 * `action=preload` causes the server to download and persist a whole remote
 * file. It is the cheapest way for an anonymous caller to consume server disk,
 * bandwidth and I/O, so it gets both an auth check and a per-client budget.
 */
const PRELOAD_WINDOW_MS = 60 * 1000;
const PRELOAD_MAX_PER_WINDOW = Math.max(
  1,
  parseInt(process.env.PROXY_PRELOAD_MAX_PER_MINUTE || '', 10) || 20
);

const preloadBuckets = new Map<string, { count: number; resetAt: number }>();

/** Upper bound on distinct tracked clients. */
const MAX_PRELOAD_BUCKETS = 5000;

/**
 * Bounds the rate-limit map so it cannot itself become a memory leak.
 *
 * The previous version only pruned *expired* buckets and only once the map had
 * already reached 5000 entries. Within a single 60-second window every bucket is
 * still live, so nothing was evictable and the map grew without limit — an
 * unauthenticated caller could force one allocation per request simply by
 * rotating `X-Forwarded-For`.
 *
 * Expired entries are dropped first; if the map is still full, the entries
 * closest to expiry go too. Shedding load takes precedence over precise
 * accounting, since an attacker rotating keys would otherwise bypass the limit
 * entirely.
 */
function prunePreloadBuckets(now: number) {
  if (preloadBuckets.size < MAX_PRELOAD_BUCKETS) {
    // Opportunistic cheap cleanup while under pressure.
    if (preloadBuckets.size > MAX_PRELOAD_BUCKETS / 2) {
      for (const [key, bucket] of preloadBuckets.entries()) {
        if (now >= bucket.resetAt) preloadBuckets.delete(key);
      }
    }
    return;
  }

  for (const [key, bucket] of preloadBuckets.entries()) {
    if (now >= bucket.resetAt) preloadBuckets.delete(key);
  }
  if (preloadBuckets.size < MAX_PRELOAD_BUCKETS) return;

  // Still full: evict soonest-to-expire entries until we are back under the cap.
  const byExpiry = [...preloadBuckets.entries()].sort((a, b) => a[1].resetAt - b[1].resetAt);
  for (const [key] of byExpiry) {
    if (preloadBuckets.size < MAX_PRELOAD_BUCKETS) break;
    preloadBuckets.delete(key);
  }
}

/**
 * Fixed-window limiter keyed by client address.
 *
 * `X-Forwarded-For` is only trustworthy behind a reverse proxy that overwrites
 * it; the shared clientKeyFor() helper owns that policy. The key is a
 * best-effort bucket only, never an authorization decision.
 */
function checkPreloadRateLimit(request: NextRequest): boolean {
  const clientKey = clientKeyFor(request);
  const now = Date.now();

  prunePreloadBuckets(now);

  const bucket = preloadBuckets.get(clientKey);
  if (!bucket || now >= bucket.resetAt) {
    preloadBuckets.set(clientKey, { count: 1, resetAt: now + PRELOAD_WINDOW_MS });
    return true;
  }
  if (bucket.count >= PRELOAD_MAX_PER_WINDOW) return false;
  bucket.count++;
  return true;
}

/* ------------------------------------------------------------------ *
 * Cache-miss download budget
 * ------------------------------------------------------------------ */

/**
 * Upper bound on NEW background downloads started per minute per client.
 *
 * A plain media GET cannot be authorized — it is ordinary playback and every
 * cache miss takes that path — but it must not be an unbounded disk-write
 * primitive either. This budget is charged only when a request actually starts
 * a download, so replaying or scrubbing cached media costs nothing.
 *
 * The default is deliberately generous enough for real browsing (seeking across
 * an album, a lecture series preloading ahead) while still bounding mass abuse.
 */
const CACHE_MISS_WINDOW_MS = 60 * 1000;
const CACHE_MISS_MAX_PER_WINDOW = Math.max(
  1,
  parseInt(process.env.PROXY_CACHE_MISS_MAX_PER_MINUTE || '', 10) || 120
);

const cacheMissBuckets = new Map<string, { count: number; resetAt: number }>();

/** Reuses the preload bucket cap so neither map can grow without bound. */
function pruneCacheMissBuckets(now: number): void {
  for (const [key, bucket] of cacheMissBuckets) {
    if (now >= bucket.resetAt) cacheMissBuckets.delete(key);
  }
  if (cacheMissBuckets.size < MAX_PRELOAD_BUCKETS) return;
  const byExpiry = [...cacheMissBuckets.entries()].sort((a, b) => a[1].resetAt - b[1].resetAt);
  for (const [key] of byExpiry) {
    if (cacheMissBuckets.size < MAX_PRELOAD_BUCKETS) break;
    cacheMissBuckets.delete(key);
  }
}

/** Fixed-window limiter for downloads started by an ordinary media GET. */
function checkCacheMissDownloadLimit(request: NextRequest): boolean {
  const clientKey = clientKeyFor(request);
  const now = Date.now();

  pruneCacheMissBuckets(now);

  const bucket = cacheMissBuckets.get(clientKey);
  if (!bucket || now >= bucket.resetAt) {
    cacheMissBuckets.set(clientKey, { count: 1, resetAt: now + CACHE_MISS_WINDOW_MS });
    return true;
  }
  if (bucket.count >= CACHE_MISS_MAX_PER_WINDOW) return false;
  bucket.count++;
  return true;
}

/* ------------------------------------------------------------------ *
 * S3: response hardening
 * ------------------------------------------------------------------ */

/**
 * Content types that a browser may render as an active document in our origin.
 * Blocking only `text/html` left SVG/XML able to execute script in the app's
 * origin when opened directly.
 */
function isActiveDocumentType(contentType: string): boolean {
  const ct = contentType.toLowerCase();
  return (
    ct.includes('text/html') ||
    ct.includes('application/xhtml') ||
    ct.includes('image/svg') ||
    ct.includes('text/xml') ||
    ct.includes('application/xml')
  );
}

/**
 * Content types the app renders inline (audio/video players, PDF iframe).
 * Everything else is forced to download rather than render in our origin.
 */
const INLINE_MEDIA_TYPES = ['audio/', 'video/', 'application/pdf', 'application/octet-stream'];

function isInlineMediaType(contentType: string): boolean {
  const ct = contentType.toLowerCase();
  return INLINE_MEDIA_TYPES.some((prefix) => ct.startsWith(prefix));
}

/**
 * Applies defence-in-depth headers to every proxied response.
 *
 * - `X-Content-Type-Options: nosniff` stops MIME confusion.
 * - Media the app legitimately displays (audio/video/PDF) is served inline so
 *   the players and the PDF iframe keep working. Everything else is forced to
 *   download and gets a locked-down CSP, so it can never render as a document
 *   in this origin.
 * - A CSP `sandbox` is deliberately NOT applied to inline PDFs: it creates a
 *   sandboxed origin that stops the browser's built-in PDF viewer from loading,
 *   which made lecture notes download instead of displaying.
 */
function applySecurityHeaders(headers: Headers, contentType: string, harden = false) {
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');

  const inline = !contentType || isInlineMediaType(contentType);

  if (inline) {
    headers.set('Content-Disposition', 'inline');
  } else {
    // Active content (SVG/XML/HTML lookalikes) never reaches here — those are
    // rejected upstream — but this is the belt-and-braces layer.
    headers.set('Content-Security-Policy', "default-src 'none'; sandbox");
    if (harden) headers.set('Content-Disposition', 'attachment');
  }
}

/**
 * Decodes one query-parameter layer without ever throwing.
 *
 * A bare "%" (common in real fayun.org filenames such as "100%講記") makes
 * `decodeURIComponent` raise URIError. That used to surface as an opaque HTTP
 * 500 from the outer catch; returning the raw value instead lets the request
 * proceed and the origin decide.
 */
function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Reverses one layer of /api/proxy wrapping.
 *
 * The value is parsed as a real query string rather than split on the first
 * "&", because legitimate media paths may themselves contain an ampersand
 * (e.g. "Master's Teaching & Glossary"). Splitting blindly truncated the path
 * at the "&", producing a 404 against the wrong file.
 */
function unwrapProxyValue(value: string): string {
  if (!value) return '';
  const marker = '/api/proxy?';
  const idx = value.indexOf(marker);
  if (idx === -1) return value;

  const query = value.slice(idx + marker.length);
  const params = new URLSearchParams(query);
  const inner = params.get('path') ?? params.get('url');
  if (inner === null) return value;
  return safeDecode(inner);
}

function sanitizePath(rawPath: string): string {
  if (!rawPath) return '';
  // Peel off nested proxy wrappers (bounded to avoid pathological input).
  let cleaned = rawPath;
  for (let i = 0; i < 8; i++) {
    const next = unwrapProxyValue(cleaned);
    if (next === cleaned) break;
    cleaned = next;
  }
  return cleaned;
}

/** Extensions the players and the PDF viewer request (audit S5). */
const PROXIED_MEDIA_EXTENSIONS = new Set([
  'mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wav', 'wma', 'flac',
  'mp4', 'm4v', 'mov', 'webm',
  'pdf'
]);

/** True for a media file under the archive's /ftpadmin/ tree. */
function isProxiedMediaPath(pathname: string, ext: string): boolean {
  if (!pathname.startsWith('/ftpadmin/')) return false;
  return PROXIED_MEDIA_EXTENSIONS.has(ext);
}

type ResolvedProxyTarget =
  | { ok: true; targetUrl: string; cacheFilePath: string; ext: string }
  | { ok: false; response: NextResponse };

/**
 * Parses and validates the target for both GET media requests and POST preload.
 *
 * Keeping this in one place means the POST path cannot accidentally use a less
 * strict URL/path validator than ordinary playback.
 */
function resolveProxyTarget(searchParams: URLSearchParams): ResolvedProxyTarget {
  const url = searchParams.get('url');
  const rawPath = searchParams.get('path');

  let targetUrl = '';
  if (url) {
    const cleanUrl = sanitizePath(url);
    // One policy for the first URL and for every redirect hop (lib/upstream).
    // S2: the protocol and port are pinned as well as the host; the hostname
    // allowlist alone accepted any port, turning the proxy into a probe for
    // non-HTTP services on the upstream host (e.g. :22, :6379, :9200).
    const checked = checkUpstreamUrl(cleanUrl);
    if (!checked.ok) {
      const message =
        checked.reason === 'invalid'
          ? 'Invalid target URL format'
          : checked.reason === 'protocol'
            ? 'Forbidden: Only HTTPS upstreams are permitted.'
            : checked.reason === 'port'
              ? 'Forbidden: Non-standard upstream ports are prohibited.'
              : 'Forbidden: Proxying to external domains is strictly prohibited.';
      return {
        ok: false,
        response: new NextResponse(message, { status: checked.reason === 'invalid' ? 400 : 403 })
      };
    }
    targetUrl = checked.url.toString();
  } else if (rawPath) {
    const cleanPath = sanitizePath(rawPath);
    if (cleanPath.includes('..')) {
      return {
        ok: false,
        response: new NextResponse('Forbidden: Invalid path sequence', { status: 400 })
      };
    }
    const formattedPath = cleanPath.startsWith('/') ? cleanPath : `/${cleanPath}`;
    targetUrl = `https://www.fayun.org/ftpadmin${encodeURI(formattedPath)}`;
  } else {
    return {
      ok: false,
      response: new NextResponse('Missing url or path parameter', { status: 400 })
    };
  }

  const urlObj = new URL(targetUrl);
  const ext = urlObj.pathname.split('.').pop()?.toLowerCase() || '';
  // Audit S5: only the media archive, and only media files. The host check
  // alone let anyone use this route to fetch any page of www.fayun.org and to
  // copy any file (up to 200 MB) into the R2 cache, pushing real lectures out.
  if (!isProxiedMediaPath(urlObj.pathname, ext)) {
    return {
      ok: false,
      response: new NextResponse('Forbidden: only media files from the archive are proxied', { status: 403 })
    };
  }
  return {
    ok: true,
    targetUrl,
    cacheFilePath: getCacheFilePath(targetUrl, ext),
    ext
  };
}

/** Upstream request headers shared by playback and cache fills. */
function upstreamRequestHeaders(): Record<string, string> {
  return {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Referer': 'https://www.fayun.org/',
    'Accept': '*/*'
  };
}

/** Workers build: copies the asset into R2 after the response is sent. */
function startR2Fill(cache: WorkersMediaCache, key: string, targetUrl: string): void {
  runInBackground(
    fillMedia(cache, key, targetUrl, {
      headers: upstreamRequestHeaders(),
      rejectContentType: isActiveDocumentType
    }).then((result) => {
      if (!result.stored && result.reason !== 'in-flight') {
        console.warn(`[Proxy] R2 cache fill skipped (${result.reason}) for ${key}`);
      }
    })
  );
}

function methodNotAllowed(message: string, allow: string): NextResponse {
  return NextResponse.json(
    { error: message },
    {
      status: 405,
      headers: {
        Allow: allow,
        'Cache-Control': 'no-store, max-age=0'
      }
    }
  );
}

interface ParsedRange {
  kind: 'ok' | 'unsatisfiable';
  start: number;
  end: number;
}

/**
 * Parses a single-range `bytes=` header, including the suffix form (`bytes=-N`)
 * which browsers use to sniff trailing metadata.
 *
 * Returns null for absent/unparseable/multi-range headers so the caller can fall
 * back to a plain 200, and `unsatisfiable` when the range lies outside the file.
 * The previous implementation treated `bytes=-1000` as `0-1000` (returning the
 * *first* bytes instead of the last) and crashed with a 500 on inverted ranges
 * like `bytes=100-50`.
 */
function parseSingleRange(header: string | null, fileSize: number): ParsedRange | 'unsatisfiable' | null {
  if (!header) return null;
  const match = /^bytes=(.*)$/i.exec(header.trim());
  if (!match) return null;

  const spec = match[1].trim();
  // Multi-range requests are not supported; serve the whole entity instead.
  if (spec.includes(',')) return null;

  const parts = spec.split('-');
  if (parts.length !== 2) return null;

  const [rawStart, rawEnd] = parts;
  const startStr = rawStart.trim();
  const endStr = rawEnd.trim();

  if (startStr === '' && endStr === '') return null;

  // Suffix form: bytes=-N => last N bytes.
  if (startStr === '') {
    const suffixLength = parseInt(endStr, 10);
    if (!Number.isFinite(suffixLength)) return null;
    if (suffixLength <= 0) return 'unsatisfiable';
    if (fileSize === 0) return 'unsatisfiable';
    const start = Math.max(0, fileSize - suffixLength);
    return { kind: 'ok', start, end: fileSize - 1 };
  }

  const start = parseInt(startStr, 10);
  if (!Number.isFinite(start)) return null;
  if (start < 0) return null;
  if (start >= fileSize) return 'unsatisfiable';

  let end: number;
  if (endStr === '') {
    end = fileSize - 1;
  } else {
    const parsedEnd = parseInt(endStr, 10);
    if (!Number.isFinite(parsedEnd)) return null;
    // Inverted ranges are invalid; fall back to a full response.
    if (parsedEnd < start) return null;
    end = Math.min(parsedEnd, fileSize - 1);
  }

  return { kind: 'ok', start, end };
}

/**
 * POST-only cache preload.
 *
 * The request body is intentionally empty; target selection stays in the query
 * string so the existing URL validation (and its tests) applies unchanged.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  let cacheFilePathForLog = '';
  try {
    const searchParams = request.nextUrl.searchParams;
    const action = searchParams.get('action');
    if (action !== 'preload') {
      return methodNotAllowed('POST only supports action=preload', 'GET');
    }

    const resolved = resolveProxyTarget(searchParams);
    if (!resolved.ok) return resolved.response;
    const { targetUrl, cacheFilePath } = resolved;
    cacheFilePathForLog = cacheFilePath;

    // Workers build without an R2 cache (unbound or MEDIA_CACHE=off): accept
    // and ignore, so the client's fire-and-forget call stays quiet.
    const r2 = isWorkers() ? workersMediaCache() : null;
    if (isWorkers() && !r2) {
      return NextResponse.json(
        { status: 'disabled' },
        { status: 202, headers: { 'Cache-Control': 'no-store, max-age=0', 'X-Robots-Tag': 'noindex' } }
      );
    }

    const auth = authorizePreloadRequest(request);
    if (!auth.ok) {
      return NextResponse.json(
        { error: auth.message },
        { status: auth.status, headers: { 'Cache-Control': 'no-store, max-age=0' } }
      );
    }

    if (!checkPreloadRateLimit(request)) {
      return NextResponse.json(
        { error: 'Too many preload requests, please slow down' },
        {
          status: 429,
          headers: {
            'Retry-After': '60',
            'Cache-Control': 'no-store, max-age=0'
          }
        }
      );
    }

    if (r2) {
      const key = mediaKey(cacheFilePath);
      if (!isFillInFlight(key) && !(await lookupMedia(r2, key))) startR2Fill(r2, key, targetUrl);
    } else if (!isCached(cacheFilePath)) {
      void cacheRemoteMedia(targetUrl, cacheFilePath);
    }

    return NextResponse.json(
      { status: 'preloading' },
      {
        headers: {
          'Cache-Control': 'no-store, max-age=0',
          'X-Robots-Tag': 'noindex'
        }
      }
    );
  } catch (error: unknown) {
    console.error(
      `[Proxy] Unhandled preload error for ${cacheFilePathForLog || '(unknown target)'}:`,
      error
    );
    return NextResponse.json(
      { error: 'Proxy error: preload failed' },
      { status: 502, headers: { 'Cache-Control': 'no-store, max-age=0' } }
    );
  }
}

export async function GET(request: NextRequest) {
  let cacheFilePathForLog = '';
  try {
    const searchParams = request.nextUrl.searchParams;
    const action = searchParams.get('action');

    // Preload mutates server-side cache state. It used to be a GET, which made
    // it reachable by prefetchers, image tags, link scanners and cross-site
    // navigations. Require POST so only an explicit same-origin fetch can
    // trigger disk writes; ordinary media playback remains GET.
    if (action === 'preload') {
      return methodNotAllowed('Preload must use POST', 'POST');
    }

    const resolved = resolveProxyTarget(searchParams);
    if (!resolved.ok) return resolved.response;
    const { targetUrl, cacheFilePath, ext } = resolved;
    cacheFilePathForLog = cacheFilePath;

    const reqHeaders = upstreamRequestHeaders();
    // Workers build: the R2 cache (null when unbound or MEDIA_CACHE=off).
    const r2 = isWorkers() ? workersMediaCache() : null;
    const r2Key = mediaKey(cacheFilePath);

    // Action: Status check endpoint
    if (action === 'status' && isWorkers()) {
      const info = r2 ? await lookupMedia(r2, r2Key) : null;
      return NextResponse.json(
        { isCached: !!info, size: info?.size ?? 0, targetUrl },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    }

    if (action === 'status') {
      let cached = isCached(cacheFilePath);
      // A poisoned entry (an HTML error page stored under a media name) reports
      // as *not* cached so the client stops preferring the broken local copy.
      if (cached && (await fileLooksLikeHtml(cacheFilePath))) {
        cached = false;
      }
      let size = 0;
      if (cached) {
        try {
          size = fs.statSync(cacheFilePath).size;
        } catch {}
      }
      return NextResponse.json({
        isCached: cached,
        size,
        targetUrl
      }, {
        headers: { 'Cache-Control': 'no-store' }
      });
    }

    // Action: Probe/speed test response
    if (action === 'probe') {
      return new NextResponse('probe-ok', {
        headers: {
          'Cache-Control': 'no-store',
          'X-Proxy-Speed-Probe': '1'
        }
      });
    }

    // Determine correct MIME type
    let contentType = '';
    if (['mp3'].includes(ext)) contentType = 'audio/mpeg';
    else if (['m4a', 'aac'].includes(ext)) contentType = 'audio/mp4';
    else if (['ogg'].includes(ext)) contentType = 'audio/ogg';
    else if (['wav'].includes(ext)) contentType = 'audio/wav';
    else if (['mp4', 'm4v', 'mov'].includes(ext)) contentType = 'video/mp4';
    else if (['webm'].includes(ext)) contentType = 'video/webm';
    else if (['pdf'].includes(ext)) contentType = 'application/pdf';
    else contentType = 'audio/mpeg';

    // -------------------------------------------------------------
    // CASE 1: CACHE HIT - Serve directly from Server Disk
    // -------------------------------------------------------------
    // The Workers build has no persistent disk: the R2 cache below replaces
    // both the disk cache-hit path and the disk background download.
    const diskCache = !isWorkers();

    // -------------------------------------------------------------
    // CASE 1b (Workers): CACHE HIT - Serve from R2
    // -------------------------------------------------------------
    if (r2) {
      const info = await lookupMedia(r2, r2Key);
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
          return new NextResponse(null, { status: 416, headers: resHeaders });
        }

        const ranged = parsed && parsed.kind === 'ok' ? parsed : null;
        const object = await readMedia(r2, r2Key, ranged ?? undefined);
        // A null body means the object was evicted between head and get; fall
        // through to the live proxy path.
        if (object) {
          runInBackground(touchMedia(r2, r2Key));
          if (ranged) {
            resHeaders.set('Content-Range', `bytes ${ranged.start}-${ranged.end}/${fileSize}`);
            resHeaders.set('Content-Length', String(ranged.end - ranged.start + 1));
            return new NextResponse(object.body as unknown as BodyInit, { status: 206, headers: resHeaders });
          }
          resHeaders.set('Content-Length', String(fileSize));
          return new NextResponse(object.body as unknown as BodyInit, { status: 200, headers: resHeaders });
        }
      }
    }

    if (diskCache && isCached(cacheFilePath)) {
      updateAccessTime(cacheFilePath);

      const stat = fs.statSync(cacheFilePath);
      const fileSize = stat.size;
      const rangeHeader = request.headers.get('range');
      const parsed = parseSingleRange(rangeHeader, fileSize);

      // Corrupt entry: evict and fall through to the live proxy path.
      //
      // The size guard that used to wrap this (`stat.size < 512`) meant only
      // tiny error pages were detected. An HTML document larger than 512 bytes
      // was served as a HIT forever, while `action=status` — which has no size
      // guard — reported the same file as *not* cached. That disagreement left
      // clients unable to recover. `fileLooksLikeHtml` reads only the first
      // 512 bytes regardless, so the guard bought nothing.
      if (await fileLooksLikeHtml(cacheFilePath)) {
        console.warn(`[Proxy] Discarding HTML-shaped cache entry: ${cacheFilePath}`);
        try {
          await fs.promises.unlink(cacheFilePath);
          invalidateCacheStats();
        } catch {}
      } else {
        const resHeaders = new Headers();
        resHeaders.set('Content-Type', contentType);
        resHeaders.set('Accept-Ranges', 'bytes');
        resHeaders.set('X-Proxy-Cache', 'HIT');
        resHeaders.set('Cache-Control', 'public, max-age=86400, s-maxage=86400');
        applySecurityHeaders(resHeaders, contentType);

        if (parsed === 'unsatisfiable') {
          // Build on the already-hardened `resHeaders` instead of a fresh object.
          // A fresh literal dropped every security header applied just above, so
          // this one response path was unhardened while all its siblings were not.
          resHeaders.set('Content-Range', `bytes */${fileSize}`);
          return new NextResponse(null, { status: 416, headers: resHeaders });
        }

        if (parsed && parsed.kind === 'ok') {
          const { start, end } = parsed;
          const chunksize = end - start + 1;
          const fileStream = fs.createReadStream(cacheFilePath, { start, end });
          // Pin the file against LRU eviction for the lifetime of the stream.
          // Without this an eviction pass could unlink a file mid-playback; an
          // already-open descriptor keeps serving on POSIX, but the next Range
          // request would fail with ENOENT.
          const releaseInUse = markCacheFileInUse(cacheFilePath);
          fileStream.once('close', releaseInUse);
          fileStream.once('error', releaseInUse);

          resHeaders.set('Content-Range', `bytes ${start}-${end}/${fileSize}`);
          resHeaders.set('Content-Length', String(chunksize));

          return new NextResponse(Readable.from(fileStream) as unknown as BodyInit, {
            status: 206,
            headers: resHeaders
          });
        }

        resHeaders.set('Content-Length', String(fileSize));
        const fileStream = fs.createReadStream(cacheFilePath);
        const releaseInUse = markCacheFileInUse(cacheFilePath);
        fileStream.once('close', releaseInUse);
        fileStream.once('error', releaseInUse);

        return new NextResponse(Readable.from(fileStream) as unknown as BodyInit, {
          status: 200,
          headers: resHeaders
        });
      }
    }

    // -------------------------------------------------------------
    // CASE 2: CACHE MISS - Proxy to Client & Trigger Formal Disk Cache Download
    // -------------------------------------------------------------
    // The background cache write is a state-changing, disk-consuming action, so
    // it needs the same budget as an explicit preload. It was previously
    // unguarded here — only `action=preload` was limited — so an anonymous
    // caller could drive unbounded disk writes simply by GETing distinct media
    // URLs (25 plain GETs produced zero throttling; 25 preloads produced 15 then
    // 429s).
    //
    // A plain media GET cannot require authorization: it IS normal playback, and
    // every cache miss takes this path. Instead the budget is charged only when
    // this request actually STARTS a new download. Repeats, scrubs and already
    // cached files consume nothing, so legitimate viewing is unaffected while
    // mass distinct-file abuse is bounded.
    // On Workers the R2 lookup above already established the miss.
    const startingNewDownload = r2
      ? !isFillInFlight(r2Key)
      : diskCache && !isCached(cacheFilePath) && !isDownloadInFlight(cacheFilePath);
    if (startingNewDownload) {
      if (!checkCacheMissDownloadLimit(request)) {
        // Playback still proceeds; only the background caching is skipped.
        console.warn('[Proxy] Cache-miss download budget exhausted; serving without caching.');
      } else if (r2) {
        startR2Fill(r2, r2Key, targetUrl);
      } else {
        void cacheRemoteMedia(targetUrl, cacheFilePath);
      }
    }

    const range = request.headers.get('range');
    if (range) {
      reqHeaders['Range'] = range;
    }

    // Redirects are re-validated hop by hop and both the response headers and
    // every body read are time-bounded (see lib/upstream). The plain fetch used
    // here before followed any redirect off the allowlist and could hang forever.
    let response: Response;
    try {
      response = await fetchUpstream(targetUrl, { headers: reqHeaders });
    } catch (error: unknown) {
      if (error instanceof UpstreamPolicyError) {
        console.warn(`[Proxy] Refused upstream redirect for ${cacheFilePath}: ${error.message}`);
        return new NextResponse('Bad gateway: upstream redirected outside the allowlist', {
          status: 502,
          headers: { 'Cache-Control': 'no-store' }
        });
      }
      if (error instanceof UpstreamTimeoutError) {
        return new NextResponse('Gateway timeout: upstream did not respond', {
          status: 504,
          headers: { 'Cache-Control': 'no-store' }
        });
      }
      throw error;
    }

    if (!response.ok && response.status !== 206) {
      return new NextResponse(`Remote asset returned ${response.status}: ${response.statusText}`, { status: response.status });
    }

    const rawContentType = (response.headers.get('content-type') || '').toLowerCase();
    // S3: block every active-document type, not just text/html. SVG and XML can
    // execute script when navigated to and this response shares the app origin.
    if (isActiveDocumentType(rawContentType)) {
      return new NextResponse('Remote asset not found (Returned active document)', { status: 404 });
    }

    const resHeaders = new Headers();
    const effectiveType = rawContentType || contentType;
    if (rawContentType) {
      resHeaders.set('Content-Type', rawContentType);
    }
    resHeaders.set('X-Proxy-Cache', 'MISS');
    resHeaders.set('Cache-Control', 'public, max-age=86400, s-maxage=86400');
    // Force anything that is not audio/video to download rather than render.
    applySecurityHeaders(resHeaders, effectiveType, true);

    // Do NOT copy the upstream Content-Length.
    //
    // undici advertises `accept-encoding: gzip, deflate` and transparently
    // DECOMPRESSES the body, while the upstream header still describes the
    // COMPRESSED byte count. Forwarding it declared a length the response did
    // not have — a live robots.txt declared 100 bytes and delivered 101 — which
    // truncates or hangs clients and desynchronises keep-alive framing. The
    // runtime sets the correct length for the body it actually sends.
    // Content-Range is still forwarded: it describes the upstream range and is
    // what a 206 response needs, and it is only sent for range requests that the
    // upstream answered without content-coding.
    if (response.headers.get('content-range')) {
      resHeaders.set('Content-Range', response.headers.get('content-range')!);
    }
    if (response.headers.get('accept-ranges')) {
      resHeaders.set('Accept-Ranges', response.headers.get('accept-ranges')!);
    }

    return new NextResponse(response.body as unknown as BodyInit, {
      status: response.status,
      headers: resHeaders
    });
  } catch (error: unknown) {
    // Do not echo internal error strings back to the client.
    console.error(`[Proxy] Unhandled error for ${cacheFilePathForLog || '(unknown target)'}:`, error);
    return new NextResponse('Proxy error: upstream request failed', { status: 502 });
  }
}
