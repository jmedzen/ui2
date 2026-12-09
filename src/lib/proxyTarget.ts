import { createHash } from 'node:crypto';
import { checkUpstreamUrl } from './upstream';

/**
 * Pure helpers shared by the /api/proxy route (Next.js) and the Worker's fast
 * path (src/lib/workersFastPath.ts), so both validate a media target, name its
 * cache entry and harden the response in exactly the same way.
 */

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
export function applySecurityHeaders(headers: Headers, contentType: string, harden = false): void {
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

export type ProxyTargetResult =
  | { ok: true; targetUrl: string; ext: string }
  | { ok: false; status: number; message: string };

/**
 * Parses and validates the target for both GET media requests and POST preload.
 *
 * Keeping this in one place means neither the POST path nor the Worker's fast
 * path can accidentally use a less strict URL/path validator than playback.
 */
export function resolveProxyTargetUrl(searchParams: URLSearchParams): ProxyTargetResult {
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
      return { ok: false, status: checked.reason === 'invalid' ? 400 : 403, message };
    }
    targetUrl = checked.url.toString();
  } else if (rawPath) {
    const cleanPath = sanitizePath(rawPath);
    if (cleanPath.includes('..')) {
      return { ok: false, status: 400, message: 'Forbidden: Invalid path sequence' };
    }
    const formattedPath = cleanPath.startsWith('/') ? cleanPath : `/${cleanPath}`;
    targetUrl = `https://www.fayun.org/ftpadmin${encodeURI(formattedPath)}`;
  } else {
    return { ok: false, status: 400, message: 'Missing url or path parameter' };
  }

  const urlObj = new URL(targetUrl);
  const ext = urlObj.pathname.split('.').pop()?.toLowerCase() || '';
  // Audit S5: only the media archive, and only media files. The host check
  // alone let anyone use this route to fetch any page of www.fayun.org and to
  // copy any file (up to 200 MB) into the R2 cache, pushing real lectures out.
  if (!isProxiedMediaPath(urlObj.pathname, ext)) {
    return { ok: false, status: 403, message: 'Forbidden: only media files from the archive are proxied' };
  }
  return { ok: true, targetUrl, ext };
}

/** MD5 of the target URL: the cache key used on disk and in R2. */
export function mediaCacheKey(targetUrlOrPath: string): string {
  return createHash('md5').update(targetUrlOrPath).digest('hex');
}

/** Cache file name for a target: `<md5 hex>.<alnum ext or "media">`. */
export function mediaCacheFileName(targetUrlOrPath: string, ext: string): string {
  const rawExt = (ext || '').split('?')[0].replace(/^\./, '');
  const cleanExt = rawExt && /^[a-zA-Z0-9]+$/.test(rawExt) ? `.${rawExt}` : '.media';
  return `${mediaCacheKey(targetUrlOrPath)}${cleanExt}`;
}

/** Content type for a proxied file, from its extension. */
export function mediaContentType(ext: string): string {
  if (ext === 'mp3') return 'audio/mpeg';
  if (ext === 'm4a' || ext === 'aac') return 'audio/mp4';
  if (ext === 'ogg') return 'audio/ogg';
  if (ext === 'wav') return 'audio/wav';
  if (ext === 'mp4' || ext === 'm4v' || ext === 'mov') return 'video/mp4';
  if (ext === 'webm') return 'video/webm';
  if (ext === 'pdf') return 'application/pdf';
  return 'audio/mpeg';
}

export interface ParsedRange {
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
export function parseSingleRange(header: string | null, fileSize: number): ParsedRange | 'unsatisfiable' | null {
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
