import { NextResponse } from 'next/server';

import { readJsonBodyLimited } from '@/lib/adminAuth';
import { appendAdminAudit } from '@/lib/adminAudit';
import { adminActor, authorizeAdmin } from '@/lib/adminGate';
import { clientKeyFor } from '@/lib/clientIp';
import { parseCatalogSource, readCatalogSource, writeCatalogSource } from '@/lib/maintenance/fayunMcp';
import { isObject, type JsonObject } from '@/lib/maintenance/py';
import { compareSources, measureSource } from '@/lib/maintenance/sourceBenchmark';
import { WORKERS_UNAVAILABLE, workersDb } from '@/lib/platform';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store, max-age=0' } as const;

function jsonError(status: number, code: string, message: string): NextResponse {
  return NextResponse.json({ error: message, code }, { status, headers: NO_STORE });
}

/**
 * Catalog source for the scanner (crawler or fayun.org MCP), and the
 * side-by-side measurement of the two. Admin only.
 *
 * GET                      → { source }
 * GET ?measure=crawler|mcp → one source's timings (8 subrequests)
 * GET ?compare=1[&course=5]→ both, plus differences and ID check (17 subrequests, 1 D1 read)
 * POST { source }          → switch; the next scan run uses it
 */
export async function GET(request: Request): Promise<NextResponse> {
  const auth = await authorizeAdmin(request, { allowToken: false });
  if (!auth.ok) return jsonError(auth.status, auth.code, auth.message);
  const db = workersDb();
  if (!db) return NextResponse.json(WORKERS_UNAVAILABLE, { status: 503, headers: NO_STORE });

  const url = new URL(request.url);
  const measure = url.searchParams.get('measure');
  if (measure !== null) {
    const source = parseCatalogSource(measure);
    if (!source) return jsonError(400, 'BAD_SOURCE', 'measure must be crawler or mcp');
    const { rowsByCategory: _rows, ...result } = await measureSource(source);
    void _rows;
    return NextResponse.json(result, { headers: NO_STORE });
  }

  if (url.searchParams.get('compare') !== null) {
    const courseId = Number.parseInt(url.searchParams.get('course') ?? '5', 10);
    const rows = await db.prepare('SELECT data FROM courses ORDER BY position').all<{ data: string }>();
    const catalog: JsonObject[] = [];
    for (const r of rows.results) {
      try {
        const parsed: unknown = JSON.parse(r.data);
        if (isObject(parsed)) catalog.push(parsed);
      } catch {
        /* skip a malformed row */
      }
    }
    return NextResponse.json(await compareSources(catalog, Number.isFinite(courseId) ? courseId : 5), { headers: NO_STORE });
  }

  return NextResponse.json({ source: await readCatalogSource(db) }, { headers: NO_STORE });
}

export async function POST(request: Request): Promise<NextResponse> {
  const auth = await authorizeAdmin(request, { allowToken: false });
  if (!auth.ok) return jsonError(auth.status, auth.code, auth.message);
  const db = workersDb();
  if (!db) return NextResponse.json(WORKERS_UNAVAILABLE, { status: 503, headers: NO_STORE });

  const contentType = (request.headers.get('content-type') || '').toLowerCase();
  if (contentType.split(';')[0]?.trim() !== 'application/json') {
    return jsonError(415, 'ADMIN_JSON_REQUIRED', 'Content-Type must be application/json');
  }
  const body = await readJsonBodyLimited(request, 1024);
  const source = parseCatalogSource(body.ok && body.value && typeof body.value === 'object' ? (body.value as { source?: unknown }).source : null);
  if (!source) return jsonError(400, 'BAD_SOURCE', 'source must be crawler or mcp');

  await writeCatalogSource(db, source);
  appendAdminAudit('admin_action', { action: 'catalog_source', source, actor: adminActor(auth), ip: clientKeyFor(request), result: 'ok' });
  return NextResponse.json({ source }, { headers: NO_STORE });
}
