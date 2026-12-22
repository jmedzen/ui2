import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { readDailyConfig, type DailyConfig } from '@/lib/dailySchedule';
import { dailyRunState, dailyTick } from '@/lib/maintenance/daily';
import type { FayunNet, ListResult, VerifyResult } from '@/lib/maintenance/fayun';
import type { Json, JsonObject } from '@/lib/maintenance/py';
import { HEAL_TASK, SCAN_TASK, startTask } from '@/lib/maintenance/runner';
import type { D1Database, D1PreparedStatement } from '@/lib/platform';
import { buildCatalogSql } from '../scripts/cf-import-catalog.mjs';

/**
 * Migration stage 5: the cron trigger's daily scan + repair on the Workers
 * build, driven tick by tick against node:sqlite standing in for D1.
 */

const ROOT = process.cwd();
const FULL = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'data', 'courses_db.json'), 'utf-8')) as JsonObject;
const CATALOG: JsonObject = { ...FULL, courses: (FULL.courses as JsonObject[]).slice(0, 6) };
const CONFIG: DailyConfig = { enabled: true, hour: 4, minute: 0, timeZone: 'Asia/Taipei' };

function fakeD1(db: DatabaseSync): D1Database {
  const prepare = (query: string, params: unknown[] = []): D1PreparedStatement => ({
    bind: (...values: unknown[]) => prepare(query, values),
    first: async <T>() => (db.prepare(query).get(...(params as never[])) as T | undefined) ?? null,
    all: async <T>() => ({ results: db.prepare(query).all(...(params as never[])) as T[] }),
    run: async () => db.prepare(query).run(...(params as never[]))
  });
  return {
    prepare: (q) => prepare(q),
    batch: async (stmts) => {
      db.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        db.exec('COMMIT');
        return out;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
  };
}

function freshDb(): { sqlite: DatabaseSync; d1: D1Database } {
  const sqlite = new DatabaseSync(':memory:');
  for (const file of fs.readdirSync(path.join(ROOT, 'migrations')).sort()) {
    sqlite.exec(fs.readFileSync(path.join(ROOT, 'migrations', file), 'utf-8'));
  }
  sqlite.exec(buildCatalogSql(CATALOG, 'v0'));
  return { sqlite, d1: fakeD1(sqlite) };
}

/** A fayun.org that lists the same courses and answers every check. */
const quietNet: FayunNet = {
  async categoryMedia(main: string, sub: string): Promise<Json> {
    return (CATALOG.courses as JsonObject[])
      .filter((c) => c.main_menu === main && c.sub_menu === sub)
      .map((c) => ({ id: c.id, name: c.name, topic: c.topic, total: c.total_episodes }));
  },
  async list(): Promise<ListResult> {
    return null;
  },
  async verify(): Promise<VerifyResult> {
    return [true, 'Valid (application/pdf)'];
  }
};

/** 2026-12-02 04:00 in Taipei. */
const FOUR_AM = Date.parse('2026-12-01T20:00:00Z');
const at = (minutes: number) => new Date(FOUR_AM + minutes * 60_000);

const runs = (sqlite: DatabaseSync) =>
  sqlite.prepare('SELECT task, status, actor FROM task_runs ORDER BY started_at, rowid').all() as Array<{
    task: string;
    status: string;
    actor: string | null;
  }>;

async function tickUntilIdle(d1: D1Database, from: number, config = CONFIG): Promise<number> {
  for (let minute = from; minute < from + 500; minute += 1) {
    const result = await dailyTick(d1, { config, now: at(minute), net: quietNet });
    if (result.action === 'idle') return minute;
  }
  throw new Error('schedule never went idle');
}

test('nothing starts before the scheduled time', async () => {
  const { d1, sqlite } = freshDb();
  const result = await dailyTick(d1, { config: CONFIG, now: at(-1), net: quietNet });
  assert.deepStrictEqual(result, { action: 'idle', reason: 'not-yet' });
  assert.strictEqual(runs(sqlite).length, 0);
  assert.strictEqual(await dailyRunState(d1, { config: CONFIG, now: at(-1) }), null);
});

test('after the scheduled time a tick runs the scan, then the repair, once per day', async () => {
  const { d1, sqlite } = freshDb();
  const first = await dailyTick(d1, { config: CONFIG, now: at(0), net: quietNet });
  assert.strictEqual(first.action, 'start');
  assert.strictEqual(first.action === 'start' && first.task, SCAN_TASK);
  assert.deepStrictEqual(await dailyRunState(d1, { config: CONFIG, now: at(0) }), { date: '2026-12-02', status: 'running' });

  const idleAt = await tickUntilIdle(d1, 1);
  assert.deepStrictEqual(
    runs(sqlite).map((r) => [r.task, r.status, r.actor]),
    [
      [SCAN_TASK, 'done', 'daily:2026-12-02'],
      [HEAL_TASK, 'done', 'daily:2026-12-02']
    ]
  );
  assert.deepStrictEqual(await dailyTick(d1, { config: CONFIG, now: at(idleAt + 1), net: quietNet }), {
    action: 'idle',
    reason: 'done-today'
  });
  assert.deepStrictEqual(await dailyRunState(d1, { config: CONFIG, now: at(idleAt) }), { date: '2026-12-02', status: 'ok' });

  // The next day starts over.
  const tomorrow = await dailyTick(d1, { config: CONFIG, now: at(24 * 60), net: quietNet });
  assert.strictEqual(tomorrow.action === 'start' && tomorrow.task, SCAN_TASK);
  assert.strictEqual(runs(sqlite).at(-1)?.actor, 'daily:2026-12-03');
});

test('B2: a run whose steps keep getting killed is given up, and the day moves on', async () => {
  const { d1, sqlite } = freshDb();
  const started = await startTask(d1, SCAN_TASK, 'daily:2026-12-02', at(0));
  assert.ok(started.ok);
  // Every step since was killed by the platform: no step finished, so the
  // lock's expiry (pushed 30 min ahead by each finished step) has passed.
  sqlite.prepare('UPDATE task_lock SET expires_at = ?').run(Math.floor(at(31).getTime() / 1000) - 60);

  const result = await dailyTick(d1, { config: CONFIG, now: at(31), net: quietNet });
  assert.strictEqual(result.action === 'start' && result.task, HEAL_TASK, 'the repair starts instead of retrying forever');
  const all = runs(sqlite);
  assert.deepStrictEqual([all[0].task, all[0].status], [SCAN_TASK, 'failed']);
  assert.strictEqual(all[1].task, HEAL_TASK);
  const failed = sqlite.prepare("SELECT result FROM task_runs WHERE task = 'Scan'").get() as { result: string };
  assert.strictEqual(JSON.parse(failed.result).error, 'stalled');
});

test('a manual run holding the lock is finished first, then the daily tasks follow', async () => {
  const { d1, sqlite } = freshDb();
  const manual = await startTask(d1, HEAL_TASK, 'admin@example.org', at(-5));
  assert.ok(manual.ok);

  const first = await dailyTick(d1, { config: CONFIG, now: at(0), net: quietNet });
  assert.strictEqual(first.action, 'step');
  await tickUntilIdle(d1, 1);
  assert.deepStrictEqual(
    runs(sqlite).map((r) => [r.task, r.status, r.actor]),
    [
      [HEAL_TASK, 'done', 'admin@example.org'],
      [SCAN_TASK, 'done', 'daily:2026-12-02'],
      [HEAL_TASK, 'done', 'daily:2026-12-02']
    ]
  );
});

test('with the schedule off, the cron still advances a manual run but starts nothing', async () => {
  const { d1, sqlite } = freshDb();
  const off = { ...CONFIG, enabled: false };
  assert.ok((await startTask(d1, SCAN_TASK, 'admin@example.org', at(-5))).ok);
  const idleAt = await tickUntilIdle(d1, 0, off);
  assert.deepStrictEqual(await dailyTick(d1, { config: off, now: at(idleAt + 1), net: quietNet }), {
    action: 'idle',
    reason: 'disabled'
  });
  assert.deepStrictEqual(
    runs(sqlite).map((r) => [r.task, r.status]),
    [[SCAN_TASK, 'done']]
  );
});

test('the scan failing does not skip the repair, and the day reports failed', async () => {
  const { d1, sqlite } = freshDb();
  const outage: FayunNet = {
    ...quietNet,
    async categoryMedia() {
      throw new Error('fayun.org unreachable');
    }
  };
  for (let minute = 0; minute < 200; minute += 1) {
    const result = await dailyTick(d1, { config: CONFIG, now: at(minute), net: minute < 5 ? outage : quietNet });
    if (result.action === 'idle') break;
  }
  assert.deepStrictEqual(
    runs(sqlite).map((r) => [r.task, r.status]),
    [
      [SCAN_TASK, 'failed'],
      [HEAL_TASK, 'done']
    ]
  );
  assert.deepStrictEqual(await dailyRunState(d1, { config: CONFIG, now: at(300) }), { date: '2026-12-02', status: 'failed' });
});

test('a past day whose repair never started reports failed, not running', async () => {
  const { d1 } = freshDb();
  assert.ok((await startTask(d1, SCAN_TASK, 'daily:2026-12-02', at(0))).ok);
  await tickUntilIdle(d1, 1, { ...CONFIG, enabled: false });
  assert.deepStrictEqual(await dailyRunState(d1, { config: CONFIG, now: at(10) }), { date: '2026-12-02', status: 'running' });
  assert.deepStrictEqual(await dailyRunState(d1, { config: CONFIG, now: at(24 * 60) }), { date: '2026-12-02', status: 'failed' });
});

test('the Workers vars configure the schedule like the Docker environment does', () => {
  assert.deepStrictEqual(readDailyConfig({ DAILY_MAINTENANCE: '1', DAILY_MAINTENANCE_TIME: '04:00', DAILY_MAINTENANCE_TZ: 'Asia/Taipei' }), CONFIG);
  assert.strictEqual(readDailyConfig({ DAILY_MAINTENANCE: '0' }).enabled, false);
  const wrangler = fs.readFileSync(path.join(ROOT, 'wrangler.jsonc'), 'utf-8');
  assert.match(wrangler, /"main": "worker\.ts"/);
  assert.match(wrangler, /"crons": \["\* \* \* \* \*"\]/);
});

test('P4: old runs are deleted, and the per-minute lookup reads through the index', async () => {
  const { d1, sqlite } = freshDb();
  const insert = sqlite.prepare(
    "INSERT INTO task_runs (id, task, status, actor, started_at, updated_at) VALUES (?, 'Scan', 'done', ?, ?, ?)"
  );
  const now = FOUR_AM / 1000;
  for (let day = 1; day <= 200; day += 1) insert.run(`old-${day}`, `daily:d${day}`, now - day * 86_400, now - day * 86_400);
  await dailyTick(d1, { config: CONFIG, now: at(0), net: quietNet });
  const left = sqlite.prepare('SELECT COUNT(*) AS n, MIN(started_at) AS oldest FROM task_runs').get() as { n: number; oldest: number };
  assert.strictEqual(left.n, 91, '90 days and the new run');
  assert.strictEqual(left.oldest, now - 90 * 86_400);

  // A site that paused for a year keeps its newest records.
  await dailyTick(d1, { config: CONFIG, now: new Date(FOUR_AM + 365 * 86_400_000), net: quietNet });
  assert.ok(runs(sqlite).length >= 30);

  const plan = sqlite
    .prepare('EXPLAIN QUERY PLAN SELECT task, status FROM task_runs WHERE started_at >= 1 AND actor = ? ORDER BY started_at')
    .all('x') as Array<{ detail: string }>;
  assert.match(plan[0].detail, /SEARCH task_runs USING INDEX task_runs_started/);
});
