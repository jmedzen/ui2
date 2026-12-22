/**
 * Browser side of the catalog download (audit 2026-12-22, P5).
 *
 * The catalog used to be compiled into the page's JavaScript and then fetched
 * again from /api/courses, so a first visit downloaded it twice (about 139 KB
 * and 55 KB compressed). Now it comes from the API only. A one-line script in
 * the HTML starts that request before any JavaScript has loaded, and a copy
 * from an earlier visit is used at once and checked afterwards.
 */

const CATALOG_URL = '/api/courses';

/**
 * Runs from the HTML of the app's pages (src/app/layout.tsx). `force-cache`
 * returns the browser's stored copy whatever its age, and goes to the network
 * only when there is none.
 */
export const EARLY_CATALOG_SCRIPT =
  `if(/^\\/($|course\\/|dir($|\\/))/.test(location.pathname)){` +
  `window.__fayunCatalog=fetch('${CATALOG_URL}',{cache:'force-cache'});` +
  `window.__fayunCatalog.catch(function(){})}`;

declare global {
  interface Window {
    __fayunCatalog?: Promise<Response>;
  }
}

/** The request started by the HTML; null when there is none or it was used. */
export function takeEarlyCatalog(): Promise<Response> | null {
  if (typeof window === 'undefined') return null;
  const early = window.__fayunCatalog ?? null;
  delete window.__fayunCatalog;
  return early;
}

const FRESH_MS = 60_000;

/**
 * True when the server sent (or confirmed) this response within the last
 * minute, so asking again would be a wasted request. A device whose clock is
 * wrong only asks once more.
 */
export function isFreshResponse(response: Response, now: number = Date.now()): boolean {
  const sent = Date.parse(response.headers.get('date') ?? '');
  return Number.isFinite(sent) && Math.abs(now - sent) < FRESH_MS;
}

/**
 * The catalog as it was at build time, for a first visit while the API is
 * down. A separate file, downloaded only then.
 */
export async function loadBundledCatalog(): Promise<unknown> {
  return (await import('@/data/courses_db.json')).default;
}
