import type { D1Database } from '../platform';
import { isObject, type Json, type JsonObject } from './py';

/**
 * Catalog source switch: the scanner's per-category course list can come from
 * the classic crawler endpoint (dbaccess.php, JSON) or from fayun.org's MCP
 * server (browse_by_section, Markdown).
 *
 * What the MCP can and cannot do (checked 2026-12-13):
 * - It lists the same courses as dbaccess.php (681 rows in 8 categories), with
 *   the same folder paths, topic, location, time and `total`.
 * - It does NOT return course IDs, poster or comment, and it has no tool that
 *   lists the files in a folder. Episode lists (and audio URLs) therefore still
 *   come from list.php in both modes; the MCP only replaces the category step.
 * - Its "Files" figure is the upstream `total` column, the number of lecture
 *   sessions, not files: 菩提道次第略論．奢摩他章 says 16 while its folder holds
 *   33 parts (01a, 01b, 02a…02d, …16c).
 *
 * Because there are no IDs, MCP rows are matched to existing catalog rows by
 * category, name and folder path (assignMcpIds). A course the catalog has never
 * seen cannot be given an ID this way and is skipped with a log line; the
 * crawler picks it up.
 */

export const MCP_URL = 'https://www.fayun.org/php/mcp-server.php';
/** MCP links are public URLs; catalog paths are relative to this prefix. */
export const MCP_PATH_PREFIX = 'https://www.fayun.org/ftpadmin';
/** browse_by_section's own ceiling. The largest category has 197 rows. */
export const MCP_MAX_RESULTS = 200;

export type CatalogSource = 'crawler' | 'mcp';
export const CATALOG_SOURCES: readonly CatalogSource[] = ['crawler', 'mcp'];
const SOURCE_KEY = 'catalog_source';

export function parseCatalogSource(value: unknown): CatalogSource | null {
  return value === 'crawler' || value === 'mcp' ? value : null;
}

/** The scanner's catalog source; one indexed D1 read. Defaults to the crawler. */
export async function readCatalogSource(db: D1Database): Promise<CatalogSource> {
  try {
    const row = await db.prepare('SELECT value FROM catalog_meta WHERE key = ?1').bind(SOURCE_KEY).first<{ value: string }>();
    return parseCatalogSource(row?.value) ?? 'crawler';
  } catch {
    return 'crawler';
  }
}

export async function writeCatalogSource(db: D1Database, source: CatalogSource): Promise<void> {
  await db.prepare('INSERT OR REPLACE INTO catalog_meta (key, value) VALUES (?1, ?2)').bind(SOURCE_KEY, source).run();
}

/* ------------------------------------------------------------------ *
 * Network
 * ------------------------------------------------------------------ */

export interface McpBrowseResult {
  text: string;
  bytes: number;
}

/** One stateless JSON-RPC tools/call (the server needs no initialize or session). */
export async function mcpBrowse(
  mainMenu: string,
  subMenu: string,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch
): Promise<McpBrowseResult> {
  const res = await fetchImpl(MCP_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'browse_by_section', arguments: { section: mainMenu, subSection: subMenu, maxResults: MCP_MAX_RESULTS } }
    }),
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`MCP HTTP ${res.status}`);
  }
  const raw = await res.text();
  const data = JSON.parse(raw) as { result?: { content?: Array<{ type?: string; text?: string }>; isError?: boolean }; error?: { message?: string } };
  if (data.error) throw new Error(`MCP error: ${data.error.message ?? 'unknown'}`);
  if (data.result?.isError) throw new Error(`MCP tool error: ${data.result.content?.[0]?.text ?? ''}`.slice(0, 200));
  const text = (data.result?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n');
  return { text, bytes: raw.length };
}

/* ------------------------------------------------------------------ *
 * Parsing
 * ------------------------------------------------------------------ */

function toPath(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed) return null;
  return trimmed.startsWith(MCP_PATH_PREFIX) ? trimmed.slice(MCP_PATH_PREFIX.length) : trimmed;
}

function field(block: string, label: string): string | null {
  const match = new RegExp(`\\*\\*${label}\\*\\*: (.*?)(?: &nbsp;|$)`, 'm').exec(block);
  return match ? match[1].trim() || null : null;
}

function link(block: string, label: string): string | null {
  const match = new RegExp(`\\[${label}\\]\\(([^)]*)\\)`).exec(block);
  return match ? toPath(match[1]) : null;
}

/** A primary link line: `🔗 **Listen Audio**: <url>`; the URL may contain spaces. */
function primary(block: string, label: string): string | null {
  const match = new RegExp(`\\*\\*${label}\\*\\*: (.+)$`, 'm').exec(block);
  return match ? toPath(match[1]) : null;
}

/** Hard cap on the Markdown we parse; a full category is under 100 KB. */
const MAX_MARKDOWN_CHARS = 2 * 1024 * 1024;

/**
 * browse_by_section Markdown → rows shaped like dbaccess.php's (no `id`).
 * Unknown labels are ignored, so a new link type upstream does not break parsing.
 */
export function parseMcpMedia(markdown: string, mainMenu: string, subMenu: string): JsonObject[] {
  const text = markdown.length > MAX_MARKDOWN_CHARS ? markdown.slice(0, MAX_MARKDOWN_CHARS) : markdown;
  const rows: JsonObject[] = [];
  for (const chunk of text.split(/^### /m).slice(1)) {
    const newline = chunk.indexOf('\n');
    const heading = (newline < 0 ? chunk : chunk.slice(0, newline)).trim();
    const name = heading.replace(/^\[relevance: [^\]]*\]\s*/, '');
    if (!name) continue;
    const block = newline < 0 ? '' : chunk.slice(newline + 1);
    const total = Number.parseInt(field(block, 'Files') ?? '', 10);
    rows.push({
      name,
      main_menu: field(block, 'Section') ?? mainMenu,
      sub_menu: field(block, 'Sub') ?? subMenu,
      topic: field(block, 'Topic'),
      location: field(block, 'Location'),
      time: field(block, 'Time'),
      total: Number.isFinite(total) ? total : 0,
      audio_path: primary(block, 'Listen Audio') ?? link(block, 'Audio'),
      video_path: primary(block, 'Watch Video') ?? link(block, 'Video'),
      lecture_path_audio: link(block, 'Lecture Notes'),
      sutra_path_audio: link(block, 'Sutra Text')
    });
  }
  return rows;
}

/* ------------------------------------------------------------------ *
 * IDs
 * ------------------------------------------------------------------ */

function norm(value: Json | undefined): string {
  if (typeof value !== 'string') return '';
  let s = value.trim();
  try {
    s = decodeURI(s);
  } catch {
    /* keep as is */
  }
  return s.replace(/^\/ftpadmin/, '').replace(/\/+$/, '');
}

function nameKey(value: Json | undefined): string {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
}

export interface McpIdResult {
  items: JsonObject[];
  /** Names of rows with no catalog match (new upstream courses). */
  unmatched: string[];
}

/**
 * Gives MCP rows the IDs of the catalog rows they describe.
 *
 * Match order, within the same category: name + audio/video folder; then the
 * audio folder, the video folder, and last the name, each only when exactly
 * one unclaimed catalog row has it. Each catalog row is claimed at
 * most once, so two upstream rows with the same name (e.g. 楞伽經四種禪 2001
 * and 2002) cannot both take one ID.
 */
export function assignMcpIds(items: Json, existing: readonly JsonObject[]): McpIdResult {
  const out: JsonObject[] = [];
  const unmatched: string[] = [];
  if (!Array.isArray(items)) return { items: out, unmatched };
  const claimed = new Set<JsonObject>();
  const pool = existing.filter((c) => c.id !== undefined && c.id !== null);

  const pick = (candidates: JsonObject[]): JsonObject | null => {
    const free = candidates.filter((c) => !claimed.has(c));
    return free.length === 1 ? free[0] : null;
  };

  const pending: JsonObject[] = [];
  for (const raw of items) {
    if (!isObject(raw)) continue;
    if (raw.id !== undefined && raw.id !== null) {
      out.push(raw);
      continue;
    }
    pending.push(raw);
  }

  // Each pass runs over every row before the next, looser one, so a loose
  // match cannot take a catalog row that another item matches more exactly.
  // The folder is the content's identity and comes before the name: names
  // repeat upstream (three courses are called 如何消除煩惱).
  const resolved = new Map<JsonObject, JsonObject>();
  const sameCat = (item: JsonObject) => pool.filter((c) => c.main_menu === item.main_menu && c.sub_menu === item.sub_menu);
  const passes: Array<(item: JsonObject, c: JsonObject) => boolean> = [
    (item, c) =>
      nameKey(c.name) === nameKey(item.name) && norm(c.audio_path) === norm(item.audio_path) && norm(c.video_path) === norm(item.video_path),
    (item, c) => norm(item.audio_path) !== '' && norm(c.audio_path) === norm(item.audio_path),
    (item, c) => norm(item.video_path) !== '' && norm(c.video_path) === norm(item.video_path),
    (item, c) => nameKey(c.name) === nameKey(item.name)
  ];
  for (const matches of passes) {
    for (const item of pending) {
      if (resolved.has(item)) continue;
      const hit = pick(sameCat(item).filter((c) => matches(item, c)));
      if (hit) {
        claimed.add(hit);
        resolved.set(item, hit);
      }
    }
  }

  for (const item of pending) {
    const hit = resolved.get(item);
    if (!hit) {
      unmatched.push(typeof item.name === 'string' ? item.name : '?');
      continue;
    }
    // Fields the MCP never returns come from the catalog row, as the merge
    // would otherwise blank them on a course that has them.
    out.push({ ...item, id: hit.id!, poster_path: hit.poster_path ?? null, comment: hit.comment ?? null });
  }
  return { items: out, unmatched };
}
