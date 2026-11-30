import { NextResponse } from 'next/server';

import { readRecentAuditEntries } from '../adminAudit';
import { runInBackground, type D1Database } from '../platform';
import { recentTaskLog, startTask, stepTask, taskStatus, type TaskName, type TaskStatus } from './runner';

/**
 * Glue between the API routes and the batch runner on the Workers build.
 */

const NO_STORE = { 'Cache-Control': 'no-store, max-age=0' } as const;

const TASK_LABEL: Record<string, string> = { Scan: '媒體同步與掃描', AutoHeal: '全站巡檢與修復' };

/**
 * Starts a run and its first step (in the background, after the response).
 * Later steps are driven by the admin panel's status poll and, from stage 5,
 * by the cron trigger.
 */
export async function startWorkersTask(db: D1Database, task: TaskName, actor: string | null): Promise<NextResponse> {
  const started = await startTask(db, task, actor);
  if (!started.ok) {
    const who = started.holder ? `（${TASK_LABEL[started.holder.task] ?? started.holder.task}，開始於 ${started.holder.startedAt}）` : '';
    return NextResponse.json(
      { error: `已有掃描或修復任務正在執行中${who}`, status: 'busy', lockHolder: started.holder },
      { status: 409, headers: NO_STORE }
    );
  }
  runInBackground(stepTask(db));
  return NextResponse.json(
    {
      message: task === 'Scan' ? 'Scan started as batch job' : 'Catalog audit & self-healing started as batch job',
      status: 'started',
      runId: started.runId,
      running: task === 'Scan' ? 'scan' : 'heal',
      recentLogs: await workersLogText(db, await taskStatus(db))
    },
    { headers: NO_STORE }
  );
}

/**
 * Advances the active run from a status poll, in the background, when no
 * other step is running. Cheap when there is nothing to do.
 */
export function nudgeWorkersTask(db: D1Database, status: TaskStatus): void {
  if (status.isRunning) runInBackground(stepTask(db));
}

/** Task log and admin audit trail, merged by time, plus a progress line. */
export async function workersLogText(db: D1Database, status: TaskStatus): Promise<string> {
  const [tasks, audit] = await Promise.all([recentTaskLog(db), readRecentAuditEntries(db, 50)]);
  const merged = [...tasks, ...audit].sort((a, b) => a.at - b.at).map((e) => e.line);
  if (status.active) {
    const { task, cursor, total, stalled } = status.active;
    const unit = task === 'Scan' ? '個分類' : '門課程';
    merged.push(
      `⏳ ${TASK_LABEL[task] ?? task}進行中：${Math.min(cursor, total)} / ${total} ${unit}` +
        (stalled ? '（目前暫停，開著這個視窗或等排程時會繼續）' : '')
    );
  }
  return merged.join('\n') || '（尚無紀錄）';
}
