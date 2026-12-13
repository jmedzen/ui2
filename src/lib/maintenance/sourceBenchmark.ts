import { DB_ACCESS_URL, LIST_PHP_URL } from './fayun';
import { assignMcpIds, mcpBrowse, parseMcpMedia, type CatalogSource } from './fayunMcp';
import { isObject, type Json, type JsonObject } from './py';
import { MENU_TARGETS } from './scan';

/**
 * Side-by-side measurement of the two catalog sources, for the admin panel.
 *
 * `measureSource` runs one source exactly as a scan's first phase does (one
 * request per category, one after another) and reports the time spent waiting
 * for fayun.org, bytes and rows. Run each source in its own request: Workers
 * Observability then shows each one's CPU time separately (inside a Worker the
 * clock stands still while JavaScript runs, so CPU cannot be timed from here).
 *
 * `compareSources` fetches both and reports what differs, how many MCP rows
 * get the right course ID, and one course's episode count from list.php,
 * which is the only place episodes come from in either mode.
 *
 * Cost per call: measure = 8 subrequests; compare = 17 subrequests and one D1
 * read of the catalog (about 700 rows). Both well inside the Free plan's 50
 * subrequests per request.
 */

export interface CategoryMeasure {
  category: string;
  ms: number;
  bytes: number;
  rows: number;
  error?: string;
}

export interface SourceMeasure {
  source: CatalogSource;
  subrequests: number;
  waitMs: number;
  bytes: number;
  rows: number;
  rowsWithFolder: number;
  categories: CategoryMeasure[];
  rowsByCategory: JsonObject[][];
}

const TIMEOUT_MS = 20_000;

async function fetchCategory(
  source: CatalogSource,
  main: string,
  sub: string,
  fetchImpl: typeof fetch
): Promise<{ bytes: number; rows: JsonObject[] }> {
  if (source === 'mcp') {
    const { text, bytes } = await mcpBrowse(main, sub, TIMEOUT_MS, fetchImpl);
    return { bytes, rows: parseMcpMedia(text, main, sub) };
  }
  const res = await fetchImpl(DB_ACCESS_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
    body: JSON.stringify({ type: 'query', target: 'media', params: { main_menu: main, sub_menu: sub } }),
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${res.status}`);
  }
  const raw = await res.text();
  const data = JSON.parse(raw) as Json;
  const list = isObject(data) && Array.isArray(data.data) ? data.data : Array.isArray(data) ? data : [];
  return { bytes: raw.length, rows: list.filter(isObject) };
}

export async function measureSource(source: CatalogSource, fetchImpl: typeof fetch = fetch): Promise<SourceMeasure> {
  const categories: CategoryMeasure[] = [];
  const rowsByCategory: JsonObject[][] = [];
  const started = Date.now();
  for (const [main, sub] of MENU_TARGETS) {
    const t0 = Date.now();
    try {
      const { bytes, rows } = await fetchCategory(source, main, sub, fetchImpl);
      categories.push({ category: `${main}/${sub}`, ms: Date.now() - t0, bytes, rows: rows.length });
      rowsByCategory.push(rows);
    } catch (error) {
      categories.push({ category: `${main}/${sub}`, ms: Date.now() - t0, bytes: 0, rows: 0, error: error instanceof Error ? error.message : String(error) });
      rowsByCategory.push([]);
    }
  }
  const all = rowsByCategory.flat();
  return {
    source,
    subrequests: MENU_TARGETS.length,
    waitMs: Date.now() - started,
    bytes: categories.reduce((n, c) => n + c.bytes, 0),
    rows: all.length,
    rowsWithFolder: all.filter((r) => Boolean(r.audio_path || r.video_path)).length,
    categories,
    rowsByCategory
  };
}

/* ------------------------------------------------------------------ *
 * Comparison
 * ------------------------------------------------------------------ */

function str(value: Json | undefined): string {
  return typeof value === 'string' ? value.trim() : value === null || value === undefined ? '' : String(value);
}

function folderKey(row: JsonObject): string {
  return `${str(row.name)}|${str(row.audio_path)}|${str(row.video_path)}`;
}

const COMPARED_FIELDS: Array<[string, (r: JsonObject) => string]> = [
  ['total', (r) => str(r.total)],
  ['topic', (r) => str(r.topic)],
  ['location', (r) => str(r.location)],
  ['time', (r) => str(r.time)],
  ['lecture', (r) => str(r.lecture_path_audio) || str(r.lecture_path_video)]
];

export interface SourceComparison {
  crawler: Omit<SourceMeasure, 'rowsByCategory'>;
  mcp: Omit<SourceMeasure, 'rowsByCategory'>;
  onlyCrawler: string[];
  onlyMcp: string[];
  fieldDiffs: Record<string, number>;
  fieldDiffExamples: string[];
  /** Fields dbaccess.php has and the MCP never returns. */
  crawlerOnlyFields: string[];
  ids: { catalogRows: number; correct: number; wrong: number; unmatched: number; examples: string[] };
  course: {
    id: number;
    name: string | null;
    crawlerTotal: number | null;
    mcpFiles: number | null;
    catalogEpisodes: number | null;
    listPhpFiles: number | null;
    folder: string | null;
  } | null;
}

function strip(m: SourceMeasure): Omit<SourceMeasure, 'rowsByCategory'> {
  const { rowsByCategory: _rows, ...rest } = m;
  void _rows;
  return rest;
}

const AUDIO_EXTS = ['.mp3', '.m4a', '.wav', '.aac', '.ogg', '.flac'];

async function countAudio(folder: string, fetchImpl: typeof fetch): Promise<number | null> {
  try {
    const res = await fetchImpl(LIST_PHP_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
      body: JSON.stringify({ src: folder }),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const data = (await res.json()) as Json;
    const list = isObject(data) ? data.data : data;
    if (!Array.isArray(list)) return null;
    return list.filter((f) => typeof f === 'string' && AUDIO_EXTS.some((ext) => f.toLowerCase().endsWith(ext))).length;
  } catch {
    return null;
  }
}

export async function compareSources(
  catalog: readonly JsonObject[],
  courseId: number,
  fetchImpl: typeof fetch = fetch
): Promise<SourceComparison> {
  const [crawler, mcp] = await Promise.all([measureSource('crawler', fetchImpl), measureSource('mcp', fetchImpl)]);

  const onlyCrawler: string[] = [];
  const onlyMcp: string[] = [];
  const fieldDiffs: Record<string, number> = {};
  const fieldDiffExamples: string[] = [];
  const ids = { catalogRows: catalog.length, correct: 0, wrong: 0, unmatched: 0, examples: [] as string[] };

  MENU_TARGETS.forEach((_, i) => {
    const crawlerRows = crawler.rowsByCategory[i];
    const mcpRows = mcp.rowsByCategory[i];
    const pool = new Map<string, JsonObject[]>();
    for (const r of mcpRows) {
      const key = folderKey(r);
      pool.set(key, [...(pool.get(key) ?? []), r]);
    }
    for (const r of crawlerRows) {
      const list = pool.get(folderKey(r));
      const match = list?.shift();
      if (!match) {
        onlyCrawler.push(`${str(r.name)}（ID ${str(r.id)}）`);
        continue;
      }
      for (const [field, get] of COMPARED_FIELDS) {
        if (get(r) !== get(match)) {
          fieldDiffs[field] = (fieldDiffs[field] ?? 0) + 1;
          if (fieldDiffExamples.length < 8) fieldDiffExamples.push(`${str(r.name)}：${field} 爬蟲「${get(r)}」/ MCP「${get(match)}」`);
        }
      }
    }
    for (const rest of pool.values()) for (const r of rest) onlyMcp.push(str(r.name));

    // IDs the scanner would give the MCP rows, checked against the crawler's.
    const crawlerIdByKey = new Map<string, string[]>();
    for (const r of crawlerRows) {
      const key = folderKey(r);
      crawlerIdByKey.set(key, [...(crawlerIdByKey.get(key) ?? []), str(r.id)]);
    }
    const assigned = assignMcpIds(mcpRows, catalog);
    ids.unmatched += assigned.unmatched.length;
    for (const name of assigned.unmatched) if (ids.examples.length < 8) ids.examples.push(`無法對應：${name}`);
    for (const r of assigned.items) {
      const expected = crawlerIdByKey.get(folderKey(r)) ?? [];
      if (expected.includes(str(r.id))) {
        ids.correct += 1;
      } else {
        ids.wrong += 1;
        if (ids.examples.length < 8) ids.examples.push(`對錯：${str(r.name)} → ID ${str(r.id)}（爬蟲為 ${expected.join('/') || '無'}）`);
      }
    }
  });

  let course: SourceComparison['course'] = null;
  const crawlerRow = crawler.rowsByCategory.flat().find((r) => str(r.id) === String(courseId));
  const catalogRow = catalog.find((r) => str(r.id) === String(courseId));
  if (crawlerRow || catalogRow) {
    const base = (crawlerRow ?? catalogRow)!;
    const mcpRow = mcp.rowsByCategory.flat().find((r) => folderKey(r) === folderKey(base));
    const folder = str(catalogRow?.audio_path) || str(crawlerRow?.audio_path) || null;
    const total = (r: JsonObject | undefined) => (r && r.total !== undefined && r.total !== null ? Number(r.total) : null);
    course = {
      id: courseId,
      name: str(base.name) || null,
      crawlerTotal: total(crawlerRow),
      mcpFiles: total(mcpRow),
      catalogEpisodes: catalogRow && catalogRow.total_episodes !== undefined ? Number(catalogRow.total_episodes) : null,
      listPhpFiles: folder ? await countAudio(folder, fetchImpl) : null,
      folder
    };
  }

  const crawlerFields = new Set<string>();
  for (const r of crawler.rowsByCategory.flat()) for (const [k, v] of Object.entries(r)) if (v !== null && v !== '') crawlerFields.add(k);
  const mcpFields = new Set<string>();
  for (const r of mcp.rowsByCategory.flat()) for (const [k, v] of Object.entries(r)) if (v !== null && v !== '') mcpFields.add(k);

  return {
    crawler: strip(crawler),
    mcp: strip(mcp),
    onlyCrawler,
    onlyMcp,
    fieldDiffs,
    fieldDiffExamples,
    crawlerOnlyFields: [...crawlerFields].filter((f) => !mcpFields.has(f)).sort(),
    ids,
    course
  };
}
