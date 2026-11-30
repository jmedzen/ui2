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

/** The catalog's `generated_at` (last scan time) from the stored header. */
export async function readCatalogGeneratedAt(db: D1Database | null = workersDb()): Promise<string | null> {
  if (!db) return null;
  const row = await db.prepare("SELECT value FROM catalog_meta WHERE key = 'header'").first<{ value: string }>();
  if (!row) return null;
  try {
    const header = JSON.parse(row.value) as { generated_at?: unknown };
    return typeof header.generated_at === 'string' ? header.generated_at : null;
  } catch {
    return null;
  }
}
