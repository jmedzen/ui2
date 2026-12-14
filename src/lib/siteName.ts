/**
 * The site's name and subtitle, safe to import from client components.
 *
 * `site.ts` reads settings from disk (node:fs), so a client component that
 * imported the name from there would pull Node built-ins into the browser
 * bundle. `site.ts` re-exports these, so server code is unchanged.
 */
export const SITE_NAME = '玅境法軒';

/** Subtitle used in the header, the share card and the manifest description. */
export const SITE_SUBTITLE = '玅境長老經典講記講述';
