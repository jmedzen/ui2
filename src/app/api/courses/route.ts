import { NextResponse } from 'next/server';
import fs from 'fs';
import { DATA_CATALOG_FILE, SRC_CATALOG_FILE } from '@/lib/catalogReconcile';
import { isWorkers, workersDb } from '@/lib/platform';
import { catalogEtag, readCatalogVersion, readWorkersCatalog } from '@/lib/workersCatalog';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

/**
 * Read-only catalog endpoint.
 *
 * Reconciling the live catalog with the bundled copy used to happen here, on
 * every GET, by course count — so the healthcheck could overwrite a newer scan
 * result with the image's older bundle. That now runs once at boot
 * (lib/catalogReconcile, called from instrumentation.ts) and compares
 * `generated_at`. This route only chooses which file to read.
 */
function getDatabasePath(): string {
  return fs.existsSync(DATA_CATALOG_FILE) ? DATA_CATALOG_FILE : SRC_CATALOG_FILE;
}

/** size + mtime + inode + ctime: a same-length same-mtime replacement still invalidates. */
function signatureOf(st: fs.Stats): string {
  return `${st.size}:${st.mtimeMs}:${st.ino}:${st.ctimeMs}`;
}

interface CachedCourses {
  filePath: string;
  rawJson: string;
  signature: string;
  etag: string;
}

let memoryCache: CachedCourses | null = null;

const REVALIDATE = 'no-cache, must-revalidate';

/**
 * Workers build: the catalog lives in D1. The version row is read first so a
 * revalidation that still matches answers 304 without loading 684 rows.
 */
async function getFromD1(request: Request): Promise<NextResponse> {
  const db = workersDb();
  if (!db) {
    return NextResponse.json({ error: 'Catalog database is not configured' }, { status: 503 });
  }

  const clientEtag = request.headers.get('if-none-match');
  const version = await readCatalogVersion(db);
  if (clientEtag && version && catalogEtag(version) === clientEtag) {
    return new NextResponse(null, {
      status: 304,
      headers: { 'ETag': clientEtag, 'Cache-Control': REVALIDATE }
    });
  }

  // Audit S4: every full load read all ~684 course rows, so about 7,300 loads
  // used up the Free plan's 5 million daily D1 row reads and took D1 down for
  // the whole site until UTC midnight. The assembled catalog is now kept in
  // this data centre's Cache API under its version, so a load costs one
  // version-row read plus one cache lookup; a new scan publishes a new version
  // and therefore a new key.
  const cache = edgeCache();
  const cacheKey = version ? `https://catalog.cache.internal/api/courses?v=${encodeURIComponent(version)}` : null;
  if (cache && cacheKey) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return catalogResponse(await hit.text(), catalogEtag(version!));
    } catch {
      /* A cache failure only costs the D1 read below. */
    }
  }

  const result = await readWorkersCatalog(db);
  if (!result.ok) {
    return NextResponse.json({ error: 'Database file not found' }, { status: 404 });
  }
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

function catalogResponse(json: string, etag: string): NextResponse {
  return new NextResponse(json, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'ETag': etag,
      'Cache-Control': REVALIDATE
    }
  });
}

/** workerd's per-data-centre cache (Free plan, custom domain), or null elsewhere. */
function edgeCache(): Cache | null {
  const storage = (globalThis as { caches?: CacheStorage & { default?: Cache } }).caches;
  return storage?.default ?? null;
}

export async function GET(request: Request) {
  if (isWorkers()) {
    try {
      return await getFromD1(request);
    } catch (error: unknown) {
      console.error('[API/Courses] D1 error:', error);
      return NextResponse.json({ error: 'Failed to load course database' }, { status: 500 });
    }
  }

  try {
    const filePath = getDatabasePath();
    const exists = fs.existsSync(filePath);
    if (!exists) {
      return NextResponse.json({ error: 'Database file not found' }, { status: 404 });
    }

    const stat = await fs.promises.stat(filePath);
    const signature = signatureOf(stat);

    if (!memoryCache || memoryCache.filePath !== filePath || memoryCache.signature !== signature) {
      const rawJson = await fs.promises.readFile(filePath, 'utf-8');
      const etag = `W/"${stat.size}-${stat.mtimeMs}-${stat.ino}"`;
      memoryCache = { filePath, rawJson, signature, etag };
    }

    // HTTP 304 Conditional Revalidation
    const clientEtag = request.headers.get('if-none-match');
    if (clientEtag && clientEtag === memoryCache.etag) {
      return new NextResponse(null, {
        status: 304,
        headers: {
          'ETag': memoryCache.etag,
          'Cache-Control': 'no-cache, must-revalidate'
        }
      });
    }

    return new NextResponse(memoryCache.rawJson, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'ETag': memoryCache.etag,
        'Cache-Control': 'no-cache, must-revalidate'
      }
    });
  } catch (error: unknown) {
    console.error('[API/Courses] Error:', error);
    return NextResponse.json({ error: 'Failed to load course database' }, { status: 500 });
  }
}
