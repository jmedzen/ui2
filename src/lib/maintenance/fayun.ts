import { mcpBrowse, parseMcpMedia, type CatalogSource } from './fayunMcp';
import { type Json } from './py';

/**
 * fayun.org endpoints used by the scanner and the healer, ported from
 * scripts/scan_fayun.py and scripts/auto_heal_catalog.py.
 *
 * The maintenance logic talks to fayun.org only through the `FayunNet`
 * interface, so a batch runner can count, cache and replay every request (see
 * runner.ts) and tests can supply a scripted network.
 */

export const DB_ACCESS_URL = 'https://www.fayun.org/public/php/dbaccess.php';
export const LIST_PHP_URL = 'https://www.fayun.org/public/php/list.php';
const USER_AGENT = 'Mozilla/5.0';

/** A list.php answer: data on success, [] for an empty/400 directory, null on failure. */
export type ListResult = Json[] | { [key: string]: Json } | null | Json;
/** verify_media_url's `(is_valid, status_reason)`. */
export type VerifyResult = [boolean, string];

export interface FayunNet {
  /** One category's courses; `source` 'mcp' asks fayun.org's MCP server instead of dbaccess.php. */
  categoryMedia(mainMenu: string, subMenu: string, source?: CatalogSource): Promise<Json>;
  list(src: string): Promise<ListResult>;
  verify(url: string): Promise<VerifyResult>;
}

/* ------------------------------------------------------------------ *
 * quote_url
 * ------------------------------------------------------------------ */

const ALWAYS_SAFE = /[A-Za-z0-9_.\-~]/;
const PATH_SAFE = "/%:@&=+$,;~()!*'";

function quote(text: string, safe: string): string {
  let out = '';
  for (const ch of text) {
    if (ch.length === 1 && (ALWAYS_SAFE.test(ch) || safe.includes(ch))) {
      out += ch;
      continue;
    }
    for (const byte of new TextEncoder().encode(ch)) {
      out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }
  return out;
}

/** urllib.parse.urlsplit, enough for http(s) URLs. */
function urlsplit(url: string): { scheme: string; netloc: string; path: string; query: string; fragment: string } {
  let rest = url;
  let scheme = '';
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(rest);
  if (schemeMatch) {
    scheme = schemeMatch[1].toLowerCase();
    rest = rest.slice(schemeMatch[0].length);
  }
  let netloc = '';
  if (rest.startsWith('//')) {
    rest = rest.slice(2);
    const end = rest.search(/[/?#]/);
    netloc = end < 0 ? rest : rest.slice(0, end);
    rest = end < 0 ? '' : rest.slice(end);
  }
  let fragment = '';
  const hash = rest.indexOf('#');
  if (hash >= 0) {
    fragment = rest.slice(hash + 1);
    rest = rest.slice(0, hash);
  }
  let query = '';
  const q = rest.indexOf('?');
  if (q >= 0) {
    query = rest.slice(q + 1);
    rest = rest.slice(0, q);
  }
  return { scheme, netloc, path: rest, query, fragment };
}

/** Percent-encodes a URL path without re-encoding existing escapes (idempotent). */
export function quoteUrl(url: string): string {
  const parts = urlsplit(url);
  let out = '';
  if (parts.scheme) out += `${parts.scheme}:`;
  if (parts.netloc || parts.scheme === 'http' || parts.scheme === 'https') out += `//${parts.netloc}`;
  out += quote(parts.path, PATH_SAFE);
  if (parts.query) out += `?${parts.query}`;
  if (parts.fragment) out += `#${parts.fragment}`;
  return out;
}

/* ------------------------------------------------------------------ *
 * Live network
 * ------------------------------------------------------------------ */

/** Turns a request's own timeout into the one it may use. */
type Clamp = (ms: number) => number;
const same: Clamp = (ms) => ms;

async function postJson(url: string, body: unknown, timeoutMs: number): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs)
  });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** fetch_category_media: raises on failure, like the Python. */
async function categoryMedia(mainMenu: string, subMenu: string, t: Clamp = same): Promise<Json> {
  const res = await postJson(
    DB_ACCESS_URL,
    { type: 'query', target: 'media', params: { main_menu: mainMenu, sub_menu: subMenu } },
    t(30_000)
  );
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`HTTP Error ${res.status}`);
  }
  const data = (await res.json()) as Json;
  if (data && typeof data === 'object' && !Array.isArray(data) && 'data' in data) return data.data;
  if (Array.isArray(data)) return data;
  return [];
}

/** The same rows from the MCP server: no IDs (see fayunMcp.ts, assignMcpIds). */
async function mcpCategoryMedia(mainMenu: string, subMenu: string, t: Clamp = same): Promise<Json> {
  const { text } = await mcpBrowse(mainMenu, subMenu, t(30_000));
  return parseMcpMedia(text, mainMenu, subMenu);
}

/** query_remote_list. */
async function list(src: string, t: Clamp = same): Promise<ListResult> {
  if (!src) return null;
  try {
    const res = await postJson(LIST_PHP_URL, { src }, t(10_000));
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return res.status === 400 ? [] : null;
    }
    const data = (await res.json()) as Json;
    if (data && typeof data === 'object' && !Array.isArray(data) && 'data' in data) return data.data;
    if (Array.isArray(data)) return data;
    return [];
  } catch {
    return null;
  }
}

/** verify_media_url: a ranged GET that rejects the HTML SPA fallback. */
async function verify(url: string, t: Clamp = same): Promise<VerifyResult> {
  if (!url || !url.startsWith('http')) return [false, 'Empty or invalid URL scheme'];
  try {
    const res = await fetch(quoteUrl(url), {
      headers: { 'User-Agent': USER_AGENT, Range: 'bytes=0-100' },
      signal: AbortSignal.timeout(t(8_000))
    });
    await res.body?.cancel().catch(() => {});
    if (res.status >= 400) return [false, `HTTP ${res.status}`];
    const ctype = (res.headers.get('content-type') || '').toLowerCase();
    if (ctype.includes('text/html')) return [false, 'Returned HTML SPA fallback page'];
    return [true, `Valid (${ctype})`];
  } catch (error) {
    return [false, errorText(error)];
  }
}

export const liveFayunNet: FayunNet = createFayunNet();

/**
 * The live network with every request timeout cut so it ends by
 * `hardDeadline` (epoch ms), with at least `minMs` (audit B4). A step runs
 * inside waitUntil, which the platform stops 30 s after the response; a
 * 30 s category request started late in a step used to outlive it.
 */
export function createFayunNet(hardDeadline = Infinity, minMs = 1_000): FayunNet {
  const t: Clamp = (ms) => Math.max(minMs, Math.min(ms, hardDeadline - Date.now()));
  return {
    categoryMedia: (main, sub, source) => (source === 'mcp' ? mcpCategoryMedia(main, sub, t) : categoryMedia(main, sub, t)),
    list: (src) => list(src, t),
    verify: (url) => verify(url, t)
  };
}
