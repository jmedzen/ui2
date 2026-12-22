import type { D1Database } from '../platform';
import { createFayunNet, type FayunNet, type ListResult, type VerifyResult } from './fayun';
import { assignMcpIds, readCatalogSource, type CatalogSource } from './fayunMcp';
import { verifyAndHealCourse } from './heal';
import { isObject, nowStamp, pyStr, type Json, type JsonObject } from './py';
import { MENU_TARGETS, mergeScan, type CategoryFetch } from './scan';
import { collectRecentUpdates } from './updates';

/**
 * Batch runner for scan and repair on the Workers build (migration stage 4).
 *
 * The Python scripts ran as one long process. A Workers Free invocation gets
 * 10 ms of CPU and 50 subrequests, so a run is split into steps that each make
 * at most STEP_REQUEST_BUDGET requests to fayun.org and keep their progress in
 * D1 (migrations/0004_maintenance.sql). Anything can call `stepTask`: the
 * start request, an admin's status poll, the automation endpoint, and (stage
 * 5) the cron trigger. A lease makes sure only one step runs at a time.
 *
 * The healer is resumable at request granularity without changing its logic:
 * every answer a course receives is cached in task_staging, and when the
 * budget runs out mid-course the step stops; the next step replays that course
 * from the start, answering from the cache, and continues where it stopped.
 * Courses are not written until the whole pass is done, and each publish keeps
 * the previous rows in catalog_snapshots.
 */

export const SCAN_TASK = 'Scan';
export const HEAL_TASK = 'AutoHeal';
export type TaskName = typeof SCAN_TASK | typeof HEAL_TASK;

const LOCK_NAME = 'catalog';
/** A run nobody advances for this long can be taken over by a new one. */
const LOCK_TTL_S = 30 * 60;
/** Longest a step may hold its lease (requests time out well before). */
const LEASE_S = 120;
/** fayun.org requests per step, under the 50-subrequest limit with room for D1. */
export const STEP_REQUEST_BUDGET = 35;
/**
 * Wall-clock budget for issuing new requests within one step (audit B4). A
 * step started from a request runs in waitUntil, which ends 30 s after the
 * response: new requests stop at 15 s, and every request must end by 27 s.
 */
export const STEP_WALL_MS = 15_000;
export const STEP_HARD_MS = 27_000;
const LOG_RETENTION_S = 30 * 24 * 60 * 60;
/** Finished runs are deleted after 90 days. */
const RUN_RETENTION_S = 90 * 86_400;
const RUNS_ALWAYS_KEPT = 30;
const SNAPSHOTS_KEPT = 5;
/** Rows per json_each write, keeping each bound parameter well under D1's limits. */
const WRITE_CHUNK = 100;

export interface RunRecord {
  id: string;
  task: string;
  ok: boolean;
  finishedAt: string;
  code: number | null;
  signal: string | null;
}

interface RunRow {
  id: string;
  task: string;
  status: string;
  cursor: number;
  total: number;
  state: string;
  actor: string | null;
}

interface StepContext {
  db: D1Database;
  net: FayunNet;
  run: RunRow;
  now: Date;
  log: (line: string) => void;
}

class Suspend extends Error {}

const seconds = (date: Date) => Math.floor(date.getTime() / 1000);

function newRunId(now: Date): string {
  return `${now.getTime().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
}

/* ------------------------------------------------------------------ *
 * Catalog access
 * ------------------------------------------------------------------ */

async function readHeader(db: D1Database): Promise<JsonObject> {
  const row = await db.prepare("SELECT value FROM catalog_meta WHERE key = 'header'").first<{ value: string }>();
  try {
    const parsed = row ? (JSON.parse(row.value) as Json) : {};
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function headerStatements(db: D1Database, header: JsonObject, now: Date) {
  const { courses: _ignored, ...rest } = header;
  void _ignored;
  const version = `${now.getTime().toString(36)}-${crypto.randomUUID().slice(0, 6)}`;
  return [
    db.prepare("INSERT OR REPLACE INTO catalog_meta (key, value) VALUES ('header', ?1)").bind(JSON.stringify(rest)),
    db.prepare("INSERT OR REPLACE INTO catalog_meta (key, value) VALUES ('version', ?1)").bind(version)
  ];
}

/* ------------------------------------------------------------------ *
 * Locking
 * ------------------------------------------------------------------ */

async function lockHolder(db: D1Database): Promise<{ run_id: string; expires_at: number } | null> {
  return db.prepare('SELECT run_id, expires_at FROM task_lock WHERE name = ?1').bind(LOCK_NAME).first();
}

export type StartResult =
  | { ok: true; runId: string }
  | { ok: false; status: 'busy'; holder: { id: string; task: string; startedAt: string } | null };

/** Creates a run and takes the catalog lock, or reports the run holding it. */
export async function startTask(db: D1Database, task: TaskName, actor: string | null, now = new Date()): Promise<StartResult> {
  const runId = newRunId(now);
  const nowS = seconds(now);
  await db
    .prepare(
      `INSERT INTO task_lock (name, run_id, expires_at) VALUES (?1, ?2, ?3)
       ON CONFLICT(name) DO UPDATE SET run_id = excluded.run_id, expires_at = excluded.expires_at
       WHERE task_lock.expires_at < ?4`
    )
    .bind(LOCK_NAME, runId, nowS + LOCK_TTL_S, nowS)
    .run();
  const holder = await lockHolder(db);
  if (holder?.run_id !== runId) {
    const run = holder
      ? await db.prepare('SELECT id, task, started_at FROM task_runs WHERE id = ?1').bind(holder.run_id).first<{ id: string; task: string; started_at: number }>()
      : null;
    return {
      ok: false,
      status: 'busy',
      holder: run ? { id: run.id, task: run.task, startedAt: new Date(run.started_at * 1000).toISOString() } : null
    };
  }

  const startLine = task === SCAN_TASK ? '🔄 === 開始連線 fayun.org 執行媒體同步與掃描 ===' : '🚑 === 開始執行全站自我巡檢與目錄自動修復 ===';
  const total =
    task === SCAN_TASK
      ? MENU_TARGETS.length
      : ((await db.prepare('SELECT COUNT(*) AS n FROM courses').first<{ n: number }>())?.n ?? 0);
  await db.batch([
    // A run that lost the lock by expiring is over.
    db
      .prepare("UPDATE task_runs SET status = 'abandoned', finished_at = ?1, updated_at = ?1 WHERE status = 'running' AND id != ?2")
      .bind(nowS, runId),
    db
      .prepare(
        "INSERT INTO task_runs (id, task, status, actor, started_at, updated_at, cursor, total, state) VALUES (?1, ?2, 'running', ?3, ?4, ?4, 0, ?5, '{}')"
      )
      .bind(runId, task, actor, nowS, total),
    db.prepare('DELETE FROM task_log WHERE at < ?1').bind(nowS - LOG_RETENTION_S),
    // Two rows a day were kept forever (audit 2026-12-22, P4). The newest
    // stay whatever their age: status and catalog snapshots refer to them.
    db
      .prepare(
        `DELETE FROM task_runs WHERE started_at < ?1 AND id NOT IN (
           SELECT id FROM task_runs ORDER BY started_at DESC LIMIT ?2)`
      )
      .bind(nowS - RUN_RETENTION_S, RUNS_ALWAYS_KEPT),
    db.prepare("DELETE FROM task_staging WHERE run_id IN (SELECT id FROM task_runs WHERE status != 'running')"),
    logStatement(db, runId, now, [startLine])
  ]);
  return { ok: true, runId };
}

function logStatement(db: D1Database, runId: string, now: Date, lines: string[]) {
  const stamp = nowStamp(now);
  return db
    .prepare('INSERT INTO task_log (at, run_id, line) SELECT ?1, ?2, value FROM json_each(?3)')
    .bind(seconds(now), runId, JSON.stringify(lines.map((line) => `[${stamp}] ${line}`)));
}

/* ------------------------------------------------------------------ *
 * Stepping
 * ------------------------------------------------------------------ */

export type StepResult =
  | { ran: false; reason: 'idle' | 'busy' }
  | { ran: true; runId: string; task: string; done: boolean; cursor: number; total: number };

/** Advances the active run by one bounded step, if no other step is running. */
export async function stepTask(
  db: D1Database,
  options: { net?: FayunNet; now?: Date; budget?: number } = {}
): Promise<StepResult> {
  const now = options.now ?? new Date();
  const nowS = seconds(now);
  const holder = await lockHolder(db);
  if (!holder) return { ran: false, reason: 'idle' };

  // Audit B2: every finished step pushes the lock's expiry LOCK_TTL_S ahead,
  // so an expired lock means no step has completed for 30 minutes — each
  // attempt is being killed by the platform (CPU or time limit), which no
  // catch block sees. Retrying it forever also kept dailyTick from ever
  // starting the next day's runs. Give the run up and release the lock.
  if (holder.expires_at < nowS) {
    await abandonStalledRun(db, holder.run_id, now);
    return { ran: false, reason: 'idle' };
  }

  const run = await db
    .prepare(
      `UPDATE task_runs SET lease_until = ?1, steps = steps + 1, updated_at = ?2
       WHERE id = ?3 AND status = 'running' AND lease_until < ?2
       RETURNING id, task, status, cursor, total, state, actor`
    )
    .bind(nowS + LEASE_S, nowS, holder.run_id)
    .first<RunRow>();
  if (!run) {
    const exists = await db.prepare("SELECT 1 AS x FROM task_runs WHERE id = ?1 AND status = 'running'").bind(holder.run_id).first();
    if (!exists) {
      // A lock without a running run (a crash between writes): release it.
      await db.prepare('DELETE FROM task_lock WHERE name = ?1 AND run_id = ?2').bind(LOCK_NAME, holder.run_id).run();
      return { ran: false, reason: 'idle' };
    }
    return { ran: false, reason: 'busy' };
  }

  const lines: string[] = [];
  const stepStart = Date.now();
  const net = options.net ?? createFayunNet(stepStart + STEP_HARD_MS);
  const ctx: StepContext = { db, net, run, now, log: (line) => lines.push(line) };
  const budget = new Budget(options.budget ?? STEP_REQUEST_BUDGET, stepStart + STEP_WALL_MS);

  let outcome: { cursor: number; state: JsonObject; finished?: { ok: boolean; extra?: JsonObject } };
  try {
    outcome = run.task === SCAN_TASK ? await scanStep(ctx, budget) : await healStep(ctx, budget);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    lines.push(`❌ 工作中止：${message}`);
    outcome = { cursor: run.cursor, state: JSON.parse(run.state), finished: { ok: false, extra: { error: message } } };
  }

  const statements = [];
  if (lines.length > 0) statements.push(logStatement(db, run.id, now, lines));
  if (outcome.finished) {
    const record: RunRecord & JsonObject = {
      id: run.id,
      task: run.task,
      ok: outcome.finished.ok,
      finishedAt: now.toISOString(),
      code: outcome.finished.ok ? 0 : 1,
      signal: null,
      ...(outcome.finished.extra ?? {})
    };
    statements.push(
      db
        .prepare(
          "UPDATE task_runs SET status = ?1, cursor = ?2, state = ?3, result = ?4, finished_at = ?5, updated_at = ?5, lease_until = 0 WHERE id = ?6"
        )
        .bind(outcome.finished.ok ? 'done' : 'failed', outcome.cursor, JSON.stringify(outcome.state), JSON.stringify(record), nowS, run.id),
      db.prepare('DELETE FROM task_lock WHERE name = ?1 AND run_id = ?2').bind(LOCK_NAME, run.id),
      db.prepare('DELETE FROM task_staging WHERE run_id = ?1').bind(run.id)
    );
  } else {
    statements.push(
      db
        .prepare('UPDATE task_runs SET cursor = ?1, state = ?2, lease_until = 0, updated_at = ?3 WHERE id = ?4')
        .bind(outcome.cursor, JSON.stringify(outcome.state), nowS, run.id),
      db.prepare('UPDATE task_lock SET expires_at = ?1 WHERE name = ?2 AND run_id = ?3').bind(nowS + LOCK_TTL_S, LOCK_NAME, run.id)
    );
  }
  await db.batch(statements);
  return { ran: true, runId: run.id, task: run.task, done: Boolean(outcome.finished), cursor: outcome.cursor, total: run.total };
}

async function abandonStalledRun(db: D1Database, runId: string, now: Date): Promise<void> {
  const nowS = seconds(now);
  const run = await db.prepare('SELECT task FROM task_runs WHERE id = ?1').bind(runId).first<{ task: string }>();
  const record: RunRecord & JsonObject = {
    id: runId,
    task: run?.task ?? '',
    ok: false,
    finishedAt: now.toISOString(),
    code: 1,
    signal: null,
    error: 'stalled'
  };
  await db.batch([
    db
      .prepare(
        "UPDATE task_runs SET status = 'failed', result = ?1, finished_at = ?2, updated_at = ?2, lease_until = 0 WHERE id = ?3 AND status = 'running'"
      )
      .bind(JSON.stringify(record), nowS, runId),
    db.prepare('DELETE FROM task_lock WHERE name = ?1 AND run_id = ?2').bind(LOCK_NAME, runId),
    db.prepare('DELETE FROM task_staging WHERE run_id = ?1').bind(runId),
    logStatement(db, runId, now, ['❌ 工作中止：30 分鐘內沒有任何步驟完成（可能超過平台的 CPU 或時間限制），已放棄並釋放鎖定。'])
  ]);
}

class Budget {
  constructor(
    public remaining: number,
    private readonly deadline: number
  ) {}
  take(): void {
    if (this.remaining <= 0 || Date.now() > this.deadline) throw new Suspend('budget');
    this.remaining -= 1;
  }
}

/* ------------------------------------------------------------------ *
 * Scan
 * ------------------------------------------------------------------ */

async function scanStep(ctx: StepContext, budget: Budget) {
  const { db, net, run, now } = ctx;
  const state = JSON.parse(run.state) as JsonObject;
  let cursor = run.cursor;

  // The catalog source is fixed when the run starts, so a switch in the admin
  // panel never mixes the two within one run.
  if (state.source !== 'crawler' && state.source !== 'mcp') {
    state.source = await readCatalogSource(db);
    ctx.log(`📡 目錄來源：${state.source === 'mcp' ? 'fayun.org MCP（browse_by_section）' : '爬蟲（dbaccess.php）'}`);
  }
  const source = state.source as CatalogSource;

  // Phase 1: one request per category.
  const writes = [];
  while (cursor < MENU_TARGETS.length) {
    try {
      budget.take();
    } catch {
      break;
    }
    const [main, sub] = MENU_TARGETS[cursor];
    let outcome: CategoryFetch;
    try {
      outcome = { items: await net.categoryMedia(main, sub, source) };
    } catch (error) {
      outcome = { error: error instanceof Error ? error.message : String(error) };
    }
    writes.push(
      db.prepare('INSERT OR REPLACE INTO task_staging (run_id, key, data) VALUES (?1, ?2, ?3)').bind(run.id, `cat:${cursor}`, JSON.stringify(outcome))
    );
    cursor += 1;
  }
  if (writes.length > 0) await db.batch(writes);
  // Merging parses the whole catalog, so it gets a step of its own.
  if (cursor < MENU_TARGETS.length || writes.length > 0) return { cursor, state };

  // Phase 2: merge and publish.
  const staged = await db
    .prepare("SELECT key, data FROM task_staging WHERE run_id = ?1 AND key LIKE 'cat:%'")
    .bind(run.id)
    .all<{ key: string; data: string }>();
  const fetched: CategoryFetch[] = MENU_TARGETS.map(() => ({ error: 'not fetched' }));
  for (const row of staged.results) fetched[Number(row.key.slice(4))] = JSON.parse(row.data) as CategoryFetch;

  const header = await readHeader(db);
  const rows = await db.prepare('SELECT id, position, data FROM courses ORDER BY position').all<{ id: number; position: number; data: string }>();
  const existingDb: JsonObject = { ...header, courses: rows.results.map((r) => JSON.parse(r.data) as Json) };
  ctx.log(`ℹ️ 已載入課程資料庫（來源：d1，共 ${rows.results.length} 筆）`);

  // MCP rows carry no IDs: take them from the catalog rows they describe.
  // Unmatched rows (courses new upstream) are left for the crawler.
  if (source === 'mcp') {
    const existing = (existingDb.courses as Json[]).filter(isObject);
    const unmatched: string[] = [];
    for (const outcome of fetched) {
      if (!('items' in outcome)) continue;
      const assigned = assignMcpIds(outcome.items, existing);
      outcome.items = assigned.items;
      unmatched.push(...assigned.unmatched);
    }
    if (unmatched.length > 0) {
      ctx.log(`⚠️ MCP 沒有課程 ID，${unmatched.length} 門無法對應到現有課程，本次略過（新課程請改用爬蟲同步）：${unmatched.slice(0, 10).join('、')}${unmatched.length > 10 ? '…' : ''}`);
    }
  }

  const merged = mergeScan(existingDb, fetched, { now: nowStamp(now), log: ctx.log });
  if (!merged.db) return { cursor, state, finished: { ok: false, extra: { result: merged.result as unknown as Json } } };

  const finalCourses = merged.db.courses as JsonObject[];
  // 「最近更新」 for the home page, kept in the header this publish writes anyway.
  const recent = collectRecentUpdates(existingDb.courses as JsonObject[], finalCourses, nowStamp(now), header.recent_updates);
  merged.db.recent_updates = recent as unknown as Json;
  const found = recent.filter((u) => u.at === nowStamp(now)).length;
  if (found > 0) ctx.log(`🆕 最近更新：本次掃描發現 ${found} 項新影音。`);
  const before = new Map(rows.results.map((r) => [r.id, r]));
  const upserts: Array<{ id: number; p: number; d: string }> = [];
  const keep = new Set<number>();
  finalCourses.forEach((course, position) => {
    const id = course.id as number;
    keep.add(id);
    const data = JSON.stringify(course);
    const old = before.get(id);
    if (!old || old.position !== position || old.data !== data) upserts.push({ id, p: position, d: data });
  });
  const removed = rows.results.filter((r) => !keep.has(r.id)).map((r) => r.id);
  await publish(ctx, upserts, removed, merged.db);
  return { cursor, state, finished: { ok: true, extra: { result: merged.result as unknown as Json } } };
}

/* ------------------------------------------------------------------ *
 * Heal
 * ------------------------------------------------------------------ */

/** Network that answers from a per-course cache first and spends the budget otherwise. */
class ReplayNet implements FayunNet {
  dirty = false;
  constructor(
    private readonly inner: FayunNet,
    private readonly budget: Budget,
    public readonly cache: Record<string, Json>
  ) {}
  async categoryMedia(): Promise<Json> {
    throw new Error('not used by the healer');
  }
  private async cached<T extends Json>(key: string, call: () => Promise<T>): Promise<T> {
    if (key in this.cache) return this.cache[key] as T;
    this.budget.take();
    const value = await call();
    this.cache[key] = value;
    this.dirty = true;
    return value;
  }
  list(src: string): Promise<ListResult> {
    return this.cached(`L:${src}`, () => this.inner.list(src) as Promise<Json>);
  }
  verify(url: string): Promise<VerifyResult> {
    return this.cached(`V:${url}`, () => this.inner.verify(url) as unknown as Promise<Json>) as unknown as Promise<VerifyResult>;
  }
}

async function healStep(ctx: StepContext, budget: Budget) {
  const { db, net, run } = ctx;
  const state = JSON.parse(run.state) as { repaired?: number; failed?: number } & JsonObject;
  let repaired = Number(state.repaired ?? 0);
  let failed = Number(state.failed ?? 0);
  let cursor = run.cursor;

  if (cursor === 0 && !state.started) {
    ctx.log(`📋 Loaded ${run.total} courses for integrity verification.`);
    state.started = true;
  }

  const namesRows = await db
    .prepare("SELECT json_extract(data, '$.name') AS name FROM courses ORDER BY position")
    .all<{ name: unknown }>();
  const names = namesRows.results.map((r) => r.name).filter((n): n is string => typeof n === 'string');

  const batch = await db
    .prepare('SELECT id, data FROM courses ORDER BY position LIMIT ?1 OFFSET ?2')
    .bind(STEP_REQUEST_BUDGET, cursor)
    .all<{ id: number; data: string }>();
  const cacheRow = await db
    .prepare('SELECT data FROM task_staging WHERE run_id = ?1 AND key = ?2')
    .bind(run.id, `cache:${cursor}`)
    .first<{ data: string }>();
  let cache: Record<string, Json> = cacheRow ? (JSON.parse(cacheRow.data) as Record<string, Json>) : {};

  const writes = [];
  for (const row of batch.results) {
    const course = JSON.parse(row.data) as Json;
    const replay = new ReplayNet(net, budget, cache);
    try {
      const [modified, notes] = await verifyAndHealCourse(course, names, replay);
      if (modified && isObject(course)) {
        repaired += 1;
        writes.push(
          db.prepare('INSERT OR REPLACE INTO task_staging (run_id, key, data) VALUES (?1, ?2, ?3)').bind(run.id, `course:${row.id}`, JSON.stringify(course))
        );
        ctx.log(
          `🔧 [修復路徑] ID: ${pyStr(course.id)} | 完整名稱: '${pyStr(course.name)}' | 分類: ${pyStr(course.main_menu_title ?? '')} ➔ ${pyStr(course.sub_menu_title ?? '')} | 修復結果: ${notes}`
        );
      }
    } catch (error) {
      if (error instanceof Suspend) {
        if (replay.dirty || cacheRow) {
          writes.push(
            db.prepare('INSERT OR REPLACE INTO task_staging (run_id, key, data) VALUES (?1, ?2, ?3)').bind(run.id, `cache:${cursor}`, JSON.stringify(cache))
          );
        }
        if (writes.length > 0) await db.batch(writes);
        return { cursor, state: { ...state, repaired, failed } };
      }
      failed += 1;
      const label = isObject(course) ? pyStr(course.name || course.id) : `record #${cursor}`;
      ctx.log(`⚠️ Error auditing course ${label}: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)} (course left unchanged)`);
    }
    writes.push(db.prepare('DELETE FROM task_staging WHERE run_id = ?1 AND key = ?2').bind(run.id, `cache:${cursor}`));
    cursor += 1;
    cache = {};
  }
  if (writes.length > 0) await db.batch(writes);
  if (cursor < run.total && batch.results.length > 0) return { cursor, state: { ...state, repaired, failed } };

  // Whole pass done: publish the repaired courses and the header fields.
  const staged = await db
    .prepare("SELECT key, data FROM task_staging WHERE run_id = ?1 AND key LIKE 'course:%'")
    .bind(run.id)
    .all<{ key: string; data: string }>();
  const positions = await db.prepare('SELECT id, position FROM courses').all<{ id: number; position: number }>();
  const positionOf = new Map(positions.results.map((r) => [r.id, r.position]));
  const upserts = staged.results.map((r) => {
    const id = Number(r.key.slice(7));
    return { id, p: positionOf.get(id) ?? 0, d: r.data };
  });
  const header = await readHeader(db);
  header.last_auto_healed_at = nowStamp(ctx.now);
  header.total_repaired_courses = repaired;
  await publish(ctx, upserts, [], header);

  let summary = `✅ Self-Healing Complete! Audited: ${run.total} | Repaired: ${repaired}`;
  if (failed) summary += ` | Failed: ${failed}`;
  ctx.log(summary);
  return {
    cursor,
    state: { ...state, repaired, failed },
    finished: { ok: failed === 0, extra: { total_audited: run.total, total_repaired: repaired, total_failed: failed } }
  };
}

/* ------------------------------------------------------------------ *
 * Publishing with a snapshot
 * ------------------------------------------------------------------ */

async function publish(
  ctx: StepContext,
  upserts: Array<{ id: number; p: number; d: string }>,
  removed: number[],
  header: JsonObject
): Promise<void> {
  const { db, run, now } = ctx;
  const touched = [...upserts.map((u) => u.id), ...removed];
  const statements = [
    // Previous rows (NULL data = did not exist) and header, for rollback.
    db
      .prepare(
        `INSERT OR REPLACE INTO catalog_snapshots (run_id, id, position, data)
         SELECT ?1, j.value, c.position, c.data FROM json_each(?2) AS j LEFT JOIN courses AS c ON c.id = j.value`
      )
      .bind(run.id, JSON.stringify(touched)),
    db
      .prepare("INSERT OR REPLACE INTO catalog_snapshots (run_id, id, position, data) SELECT ?1, -1, NULL, value FROM catalog_meta WHERE key = 'header'")
      .bind(run.id),
    db
      .prepare(
        `DELETE FROM catalog_snapshots WHERE run_id NOT IN (
           SELECT id FROM task_runs WHERE status IN ('done', 'running') ORDER BY started_at DESC LIMIT ?1)`
      )
      .bind(SNAPSHOTS_KEPT)
  ];
  for (let i = 0; i < upserts.length; i += WRITE_CHUNK) {
    statements.push(
      db
        .prepare(
          `INSERT INTO courses (id, position, data)
           SELECT json_extract(value, '$.id'), json_extract(value, '$.p'), json_extract(value, '$.d') FROM json_each(?1) WHERE true
           ON CONFLICT(id) DO UPDATE SET position = excluded.position, data = excluded.data`
        )
        .bind(JSON.stringify(upserts.slice(i, i + WRITE_CHUNK)))
    );
  }
  if (removed.length > 0) {
    statements.push(db.prepare('DELETE FROM courses WHERE id IN (SELECT value FROM json_each(?1))').bind(JSON.stringify(removed)));
  }
  statements.push(...headerStatements(db, header, now));
  // One batch is one transaction in D1: the catalog never shows half a publish.
  await db.batch(statements);
}

/** Restores the catalog rows and header a finished run replaced. */
export async function rollbackRun(db: D1Database, runId: string, now = new Date()): Promise<number> {
  const rows = await db
    .prepare('SELECT id, position, data FROM catalog_snapshots WHERE run_id = ?1')
    .bind(runId)
    .all<{ id: number; position: number | null; data: string | null }>();
  if (rows.results.length === 0) return 0;
  const header = rows.results.find((r) => r.id === -1);
  const restore = rows.results.filter((r) => r.id !== -1 && r.data !== null).map((r) => ({ id: r.id, p: r.position ?? 0, d: r.data }));
  const drop = rows.results.filter((r) => r.id !== -1 && r.data === null).map((r) => r.id);
  const statements = [];
  for (let i = 0; i < restore.length; i += WRITE_CHUNK) {
    statements.push(
      db
        .prepare(
          `INSERT INTO courses (id, position, data)
           SELECT json_extract(value, '$.id'), json_extract(value, '$.p'), json_extract(value, '$.d') FROM json_each(?1) WHERE true
           ON CONFLICT(id) DO UPDATE SET position = excluded.position, data = excluded.data`
        )
        .bind(JSON.stringify(restore.slice(i, i + WRITE_CHUNK)))
    );
  }
  if (drop.length > 0) statements.push(db.prepare('DELETE FROM courses WHERE id IN (SELECT value FROM json_each(?1))').bind(JSON.stringify(drop)));
  if (header?.data) statements.push(...headerStatements(db, JSON.parse(header.data) as JsonObject, now));
  await db.batch(statements);
  return restore.length + drop.length;
}

/* ------------------------------------------------------------------ *
 * Status
 * ------------------------------------------------------------------ */

export interface TaskStatus {
  isRunning: boolean;
  active: { id: string; task: string; cursor: number; total: number; startedAt: string; stalled: boolean } | null;
  lastRun: RunRecord | null;
}

/**
 * The fields of a run record anyone may see (audit S10). A failed run's
 * record carries the raw error text, which can name D1 or network internals;
 * the public status endpoints show only the outcome.
 */
export function publicRunRecord(record: RunRecord | null): RunRecord | null {
  if (!record) return null;
  return {
    id: record.id,
    task: record.task,
    ok: record.ok,
    finishedAt: record.finishedAt,
    code: record.code,
    signal: record.signal
  };
}

export async function taskStatus(db: D1Database, now = new Date()): Promise<TaskStatus> {
  const nowS = seconds(now);
  const holder = await lockHolder(db);
  let active: TaskStatus['active'] = null;
  if (holder && holder.expires_at >= nowS) {
    const run = await db
      .prepare("SELECT id, task, cursor, total, started_at, updated_at FROM task_runs WHERE id = ?1 AND status = 'running'")
      .bind(holder.run_id)
      .first<{ id: string; task: string; cursor: number; total: number; started_at: number; updated_at: number }>();
    if (run) {
      active = {
        id: run.id,
        task: run.task,
        cursor: run.cursor,
        total: run.total,
        startedAt: new Date(run.started_at * 1000).toISOString(),
        stalled: nowS - run.updated_at > 5 * 60
      };
    }
  }
  // Runs never overlap (one lock), so the last started is the last finished;
  // started_at is the indexed column.
  const last = await db
    .prepare("SELECT result FROM task_runs WHERE status IN ('done', 'failed') ORDER BY started_at DESC LIMIT 1")
    .first<{ result: string | null }>();
  let lastRun: RunRecord | null = null;
  try {
    lastRun = last?.result ? (JSON.parse(last.result) as RunRecord) : null;
  } catch {
    lastRun = null;
  }
  return { isRunning: Boolean(active), active, lastRun };
}

/** The newest task log lines with their timestamps (seconds), oldest first. */
export async function recentTaskLog(db: D1Database, limit = 300): Promise<Array<{ at: number; line: string }>> {
  const { results } = await db
    .prepare('SELECT at, line FROM task_log ORDER BY id DESC LIMIT ?1')
    .bind(limit)
    .all<{ at: number; line: string }>();
  return results.reverse();
}
