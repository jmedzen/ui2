import { readDailyConfig, zonedParts, type DailyConfig } from '../dailySchedule';
import type { D1Database } from '../platform';
import { pruneSyncVaults } from '../syncStore';
import type { FayunNet } from './fayun';
import { HEAL_TASK, SCAN_TASK, startTask, stepTask, type StepResult, type TaskName } from './runner';

/**
 * Daily maintenance on the Workers build (migration stage 5).
 *
 * One cron trigger fires every minute. Each tick does at most one thing:
 *  - a run is active (from the panel or from the schedule): advance it one
 *    batch, exactly like the panel's poll does;
 *  - otherwise, once the configured time has passed today, start the next
 *    daily task that has not run yet today: scan first, then repair. Like the
 *    Docker scheduler, the repair runs even when the scan failed.
 *
 * Daily runs are marked with actor `daily:<YYYY-MM-DD>` (date in the
 * configured zone), which is how a tick knows what today has already done. A
 * manual run holding the lock at the scheduled time is stepped to completion
 * first; the daily tasks follow it. Starting goes through the same catalog
 * lock as the buttons, so the two can never overlap.
 */

const ACTOR_PREFIX = 'daily:';
const DAILY_ORDER: readonly TaskName[] = [SCAN_TASK, HEAL_TASK];

export type DailyTickResult =
  | { action: 'step'; step: StepResult }
  | { action: 'start'; task: TaskName; runId: string; step: StepResult }
  | { action: 'idle'; reason: 'disabled' | 'not-yet' | 'done-today' | 'busy' };

export interface DailyRunState {
  date: string;
  status: 'running' | 'ok' | 'failed';
}

interface DailyRow {
  task: string;
  status: string;
}

async function runsFor(db: D1Database, dateKey: string): Promise<DailyRow[]> {
  // Bounded by start time so it reads the last few rows through the
  // task_runs_started index. By actor alone it read the whole table, every
  // minute from 04:00 to midnight (audit 2026-12-22, P4). Two days of margin
  // cover any time zone.
  const since = Date.parse(`${dateKey}T00:00:00Z`) / 1000 - 2 * 86_400;
  const { results } = await db
    .prepare('SELECT task, status FROM task_runs WHERE started_at >= ?2 AND actor = ?1 ORDER BY started_at')
    .bind(ACTOR_PREFIX + dateKey, since)
    .all<DailyRow>();
  return results;
}

export async function dailyTick(
  db: D1Database,
  options: { config?: DailyConfig; now?: Date; net?: FayunNet } = {}
): Promise<DailyTickResult> {
  const now = options.now ?? new Date();
  const config = options.config ?? readDailyConfig();

  // An active run always gets its batch, whether or not the schedule is on.
  const step = await stepTask(db, { now, net: options.net });
  if (step.ran || step.reason === 'busy') return { action: 'step', step };

  if (!config.enabled) return { action: 'idle', reason: 'disabled' };
  const { dateKey, minuteOfDay } = zonedParts(now, config.timeZone);
  if (minuteOfDay < config.hour * 60 + config.minute) return { action: 'idle', reason: 'not-yet' };

  const done = new Set((await runsFor(db, dateKey)).map((r) => r.task));
  const next = DAILY_ORDER.find((task) => !done.has(task));
  if (!next) return { action: 'idle', reason: 'done-today' };

  const started = await startTask(db, next, ACTOR_PREFIX + dateKey, now);
  if (!started.ok) return { action: 'idle', reason: 'busy' };
  // Once a day, with the day's first task: drop sync vaults unused for 90 days.
  if (next === SCAN_TASK) {
    try {
      await pruneSyncVaults(db, undefined, now.getTime());
    } catch (error) {
      console.warn('[Cron] sync cleanup failed:', error);
    }
  }
  return { action: 'start', task: next, runId: started.runId, step: await stepTask(db, { now, net: options.net }) };
}

/**
 * The most recent day the schedule ran, for the admin panel's 「每日自動維護」
 * card: running until both tasks have finished, then ok only if both
 * succeeded. A past day whose repair never started counts as failed.
 */
export async function dailyRunState(
  db: D1Database,
  options: { config?: DailyConfig; now?: Date } = {}
): Promise<DailyRunState | null> {
  const config = options.config ?? readDailyConfig();
  const today = zonedParts(options.now ?? new Date(), config.timeZone).dateKey;
  const latest = await db
    .prepare("SELECT actor FROM task_runs WHERE actor LIKE 'daily:%' ORDER BY started_at DESC LIMIT 1")
    .first<{ actor: string }>();
  if (!latest) return null;
  const date = latest.actor.slice(ACTOR_PREFIX.length);
  const runs = await runsFor(db, date);
  const byTask = new Map(runs.map((r) => [r.task, r.status]));
  const missing = DAILY_ORDER.some((task) => !byTask.has(task));
  if (runs.some((r) => r.status === 'running') || (missing && date === today)) {
    return { date, status: 'running' };
  }
  return { date, status: DAILY_ORDER.every((task) => byTask.get(task) === 'done') ? 'ok' : 'failed' };
}
