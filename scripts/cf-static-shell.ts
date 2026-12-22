/**
 * Runs after `opennextjs-cloudflare build` and finishes the static assets:
 *
 *  - `index.html`: the prerendered home page. Cloudflare then answers `/`
 *    without running the Worker (free, no CPU), and the Worker serves the same
 *    file for /course/… and /dir/… (src/lib/workersFastPath.ts).
 *  - `_headers`: a year of caching for the content-hashed files under
 *    /_next/static (the default makes browsers re-check each one on every
 *    visit), and the page security headers for `/`, which no Worker code adds.
 *
 * Fails the build when the prerendered page is missing, rather than deploying
 * a site whose pages silently fall back to the expensive path.
 */
import fs from 'node:fs';
import path from 'node:path';

import { documentHeaders } from '../src/lib/documentHeaders';

/** The HTML of the prerendered `/`, from OpenNext's incremental cache files. */
export function findShellHtml(openNextDir: string): string {
  const buildId = fs.readFileSync(path.join(openNextDir, 'assets', 'BUILD_ID'), 'utf-8').trim();
  const root = path.join(openNextDir, 'cache', buildId);
  const pages = (fs.readdirSync(root, { recursive: true }) as string[]).filter(
    (file) => path.basename(file) === 'index.cache'
  );
  if (pages.length !== 1) throw new Error(`Expected one prerendered index page in ${root}, found ${pages.length}.`);
  const { html } = JSON.parse(fs.readFileSync(path.join(root, pages[0]), 'utf-8')) as { html?: unknown };
  if (typeof html !== 'string' || !html.includes('/_next/static/')) {
    throw new Error(`${pages[0]} holds no usable HTML.`);
  }
  return html;
}

export function headersFile(): string {
  const page = documentHeaders().map(([name, value]) => `  ${name}: ${value}`);
  return ['/', ...page, '', '/_next/static/*', '  Cache-Control: public, max-age=31536000, immutable', ''].join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]).endsWith(`${path.sep}cf-static-shell.ts`)) {
  const openNextDir = path.join(process.cwd(), '.open-next');
  const assets = path.join(openNextDir, 'assets');
  const html = findShellHtml(openNextDir);
  fs.writeFileSync(path.join(assets, 'index.html'), html);
  fs.writeFileSync(path.join(assets, '_headers'), headersFile());
  console.log(`[cf-static-shell] index.html (${html.length} chars) and _headers written`);
}
