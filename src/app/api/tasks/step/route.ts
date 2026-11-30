import { NextResponse } from 'next/server';

import { appendAdminAudit } from '@/lib/adminAudit';
import { authorizeAdmin } from '@/lib/adminGate';
import { stepTask } from '@/lib/maintenance/runner';
import { WORKERS_UNAVAILABLE, isWorkers, workersDb } from '@/lib/platform';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store, max-age=0' } as const;

/**
 * Advances the active scan/repair run by one batch (Workers build).
 *
 * For automation holding an Access service token, and for operators who want
 * to push a run along without the panel open. The cron trigger (stage 5)
 * calls the runner directly. Safe to call at any time: a step that is already
 * running, or no run at all, is a no-op.
 */
export async function POST(request: Request): Promise<NextResponse> {
  if (!isWorkers()) return NextResponse.json({ error: 'Not found' }, { status: 404, headers: NO_STORE });
  const auth = await authorizeAdmin(request);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.message, code: auth.code }, { status: auth.status, headers: NO_STORE });
  }
  const db = workersDb();
  if (!db) return NextResponse.json(WORKERS_UNAVAILABLE, { status: 503, headers: NO_STORE });
  const result = await stepTask(db);
  if (result.ran && result.done) {
    appendAdminAudit('admin_action', { action: 'task_step', via: auth.via, run: result.runId, result: 'finished' });
  }
  return NextResponse.json(result, { headers: NO_STORE });
}
