import { NextResponse } from 'next/server';

import { isCrossSiteRequest } from '@/lib/adminAuth';
import { authorizeAdmin } from '@/lib/adminGate';
import { workersDb } from '@/lib/platform';
import { USAGE_EVENTS, isUsageEvent, taipeiDay } from '@/lib/usageEvents';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store, max-age=0' } as const;
/** Days of counts shown to the admin. */
const REPORT_DAYS = 30;

/**
 * Anonymous usage counter (learning audit item 16).
 *
 * POST adds one to today's count for a known event name. Nothing else from
 * the request is read or kept. Outside Workers (no D1) it is a no-op.
 */
export async function POST(request: Request): Promise<NextResponse> {
  if (isCrossSiteRequest(request)) return new NextResponse(null, { status: 403 });
  let event: unknown = null;
  try {
    const text = await request.text();
    if (text.length > 200) return new NextResponse(null, { status: 413 });
    event = (JSON.parse(text) as { e?: unknown })?.e;
  } catch {
    return new NextResponse(null, { status: 400 });
  }
  if (!isUsageEvent(event)) return new NextResponse(null, { status: 400 });

  const db = workersDb();
  if (db) {
    try {
      await db
        .prepare(
          'INSERT INTO usage_daily (day, event, count) VALUES (?, ?, 1) ' +
            'ON CONFLICT(day, event) DO UPDATE SET count = count + 1'
        )
        .bind(taipeiDay(), event)
        .run();
    } catch (error) {
      console.warn('[stats] count failed:', error);
    }
  }
  return new NextResponse(null, { status: 204, headers: NO_STORE });
}

/** Last 30 days of counts, for the admin panel. */
export async function GET(request: Request): Promise<NextResponse> {
  const auth = await authorizeAdmin(request, { allowToken: false });
  if (!auth.ok) {
    return NextResponse.json({ error: auth.message, code: auth.code }, { status: auth.status, headers: NO_STORE });
  }
  const db = workersDb();
  if (!db) return NextResponse.json({ available: false, labels: USAGE_EVENTS, rows: [] }, { headers: NO_STORE });
  const since = taipeiDay(Date.now() - (REPORT_DAYS - 1) * 86_400_000);
  try {
    const { results } = await db
      .prepare('SELECT day, event, count FROM usage_daily WHERE day >= ? ORDER BY day DESC')
      .bind(since)
      .all<{ day: string; event: string; count: number }>();
    return NextResponse.json({ available: true, labels: USAGE_EVENTS, since, rows: results }, { headers: NO_STORE });
  } catch (error) {
    return NextResponse.json(
      { available: false, labels: USAGE_EVENTS, rows: [], error: String(error) },
      { status: 500, headers: NO_STORE }
    );
  }
}
