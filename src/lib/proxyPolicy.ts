/**
 * Upstream policy shared by the media proxy route and the cron that fills
 * the R2 cache (audit M2).
 */

/**
 * Content types that a browser may render as an active document in our origin.
 * Blocking only `text/html` left SVG/XML able to execute script in the app's
 * origin when opened directly.
 */
export function isActiveDocumentType(contentType: string): boolean {
  const ct = contentType.toLowerCase();
  return (
    ct.includes('text/html') ||
    ct.includes('application/xhtml') ||
    ct.includes('image/svg') ||
    ct.includes('text/xml') ||
    ct.includes('application/xml')
  );
}

/** Upstream request headers shared by playback and cache fills. */
export function upstreamRequestHeaders(): Record<string, string> {
  return {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Referer': 'https://www.fayun.org/',
    'Accept': '*/*'
  };
}

