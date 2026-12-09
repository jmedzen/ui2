import { workersDb, type D1Database } from './platform';

/**
 * Catalog reads on the Cloudflare Workers build (D1 instead of courses_db.json).
 *
 * The response is assembled from stored JSON text rather than parsed and
 * re-serialised: parsing ~900 KB per request would not fit the 10 ms CPU
 * budget of the Workers Free plan. The rows are inserted by
 * scripts/cf-import-catalog.mjs, which validates every course on the way in.
 */

export interface WorkersCatalog {
  json: string;
  etag: string;
}

export type WorkersCatalogResult =
  | { ok: true; catalog: WorkersCatalog }
  | { ok: false; reason: 'unconfigured' | 'empty' };

/** Weak ETag derived from the import version. */
export function catalogEtag(version: string): string {
  return `W/"d1-${version.replace(/[^A-Za-z0-9._-]/g, '')}"`;
}

/** Joins the stored header object and course rows into one catalog document. */
export function assembleCatalogJson(header: string, courseRows: string[]): string {
  const trimmed = header.trim();
  const body = `"courses":[${courseRows.join(',')}]`;
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return `{${body}}`;
  const inner = trimmed.slice(1, -1).trim();
  return inner ? `{${inner},${body}}` : `{${body}}`;
}

/** The current catalog version, or null when nothing has been imported. */
export async function readCatalogVersion(db: D1Database): Promise<string | null> {
  const row = await db
    .prepare("SELECT value FROM catalog_meta WHERE key = 'version'")
    .first<{ value: string }>();
  return row?.value ?? null;
}

export async function readWorkersCatalog(db: D1Database | null = workersDb()): Promise<WorkersCatalogResult> {
  if (!db) return { ok: false, reason: 'unconfigured' };

  const [meta, rows] = await Promise.all([
    db.prepare("SELECT key, value FROM catalog_meta WHERE key IN ('header', 'version')").all<{ key: string; value: string }>(),
    db.prepare('SELECT data FROM courses ORDER BY position').all<{ data: string }>()
  ]);

  const values = new Map(meta.results.map((r) => [r.key, r.value]));
  const version = values.get('version');
  if (!version || rows.results.length === 0) return { ok: false, reason: 'empty' };

  return {
    ok: true,
    catalog: {
      json: assembleCatalogJson(values.get('header') ?? '{}', rows.results.map((r) => r.data)),
      etag: catalogEtag(version)
    }
  };
}

/** Course count for the health endpoint, without loading the rows. */
export async function countWorkersCourses(db: D1Database | null = workersDb()): Promise<number> {
  if (!db) return 0;
  const row = await db.prepare('SELECT COUNT(*) AS n FROM courses').first<{ n: number }>();
  return row?.n ?? 0;
}

/** The stored catalog header (everything but `courses`), or {} when absent. */
export async function readCatalogHeader(db: D1Database | null = workersDb()): Promise<Record<string, unknown>> {
  if (!db) return {};
  const row = await db.prepare("SELECT value FROM catalog_meta WHERE key = 'header'").first<{ value: string }>();
  if (!row) return {};
  try {
    const header = JSON.parse(row.value) as unknown;
    return header && typeof header === 'object' && !Array.isArray(header) ? (header as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The catalog's `generated_at` (last scan time) from the stored header. */
export async function readCatalogGeneratedAt(db: D1Database | null = workersDb()): Promise<string | null> {
  const header = await readCatalogHeader(db);
  return typeof header.generated_at === 'string' ? header.generated_at : null;
}

const CATALOG_REVALIDATE = 'no-cache, must-revalidate';

interface CatalogCache {
  match(request: string): Promise<Response | undefined>;
  put(request: string, response: Response): Promise<void>;
}

function catalogResponse(body: BodyInit, etag: string): Response {
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ETag: etag, 'Cache-Control': CATALOG_REVALIDATE }
  });
}

function jsonError(error: string, status: number): Response {
  return new Response(JSON.stringify({ error }), { status, headers: { 'Content-Type': 'application/json' } });
}

/**
 * GET /api/courses on the Workers build. Called by the Worker's fast path
 * (before OpenNext) and by the Next route as a fallback.
 *
 * The version row is read first so a revalidation that still matches answers
 * 304 without loading 684 rows.
 *
 * Audit S4: every full load read all ~684 course rows, so about 7,300 loads
 * used up the Free plan's 5 million daily D1 row reads. The assembled catalog
 * is kept in this data centre's Cache API under its version, so a load costs
 * one version-row read plus one cache lookup; a new scan publishes a new
 * version and therefore a new key.
 *
 * CPU (Free plan, 10 ms): a cache hit hands the cached body (~900 KB) to the
 * response as is, so it is piped natively and never copied through JavaScript.
 */
export async function serveCatalog(request: Request, db: D1Database, cache: CatalogCache | null): Promise<Response> {
  const clientEtag = request.headers.get('if-none-match');
  const version = await readCatalogVersion(db);
  if (clientEtag && version && catalogEtag(version) === clientEtag) {
    return new Response(null, { status: 304, headers: { ETag: clientEtag, 'Cache-Control': CATALOG_REVALIDATE } });
  }

  const cacheKey = version ? `https://catalog.cache.internal/api/courses?v=${encodeURIComponent(version)}` : null;
  if (cache && cacheKey) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit?.body) return catalogResponse(hit.body, catalogEtag(version!));
    } catch {
      /* A cache failure only costs the D1 read below. */
    }
  }

  const result = await readWorkersCatalog(db);
  if (!result.ok) return jsonError('Database file not found', 404);
  if (cache && cacheKey && catalogEtag(version!) === result.catalog.etag) {
    try {
      await cache.put(
        cacheKey,
        new Response(result.catalog.json, {
          headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=86400' }
        })
      );
    } catch {
      /* Not cached this time; the next load tries again. */
    }
  }
  return catalogResponse(result.catalog.json, result.catalog.etag);
}

/** workerd's per-data-centre cache (Free plan, custom domain), or null elsewhere. */
export function defaultEdgeCache(): CatalogCache | null {
  const storage = (globalThis as { caches?: { default?: CatalogCache } }).caches;
  return storage?.default ?? null;
}
