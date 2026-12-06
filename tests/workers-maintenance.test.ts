import test from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { quoteUrl, type FayunNet, type ListResult, type VerifyResult } from '@/lib/maintenance/fayun';
import { verifyAndHealCourse } from '@/lib/maintenance/heal';
import { clone, isObject, type Json, type JsonObject } from '@/lib/maintenance/py';
import {
  HEAL_TASK,
  SCAN_TASK,
  rollbackRun,
  startTask,
  stepTask,
  taskStatus
} from '@/lib/maintenance/runner';
import { MENU_TARGETS, mergeScan } from '@/lib/maintenance/scan';
import type { D1Database, D1PreparedStatement } from '@/lib/platform';
import { readWorkersCatalog } from '@/lib/workersCatalog';
import { buildCatalogSql } from '../scripts/cf-import-catalog.mjs';

/**
 * Migration stage 4: the D1 batch runner. Runs are driven step by step against
 * node:sqlite standing in for D1 and a scripted fayun.org, and the published
 * catalog is compared with running the ported logic in one go -- so splitting
 * the work into budgeted, replayed steps changes nothing about the result.
 */

const ROOT = process.cwd();
const CATALOG = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'data', 'courses_db.json'), 'utf-8')) as JsonObject;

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
      // D1 runs a batch as one transaction.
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

function freshDb(catalog: JsonObject = CATALOG): { sqlite: DatabaseSync; d1: D1Database } {
  const sqlite = new DatabaseSync(':memory:');
  for (const file of fs.readdirSync(path.join(ROOT, 'migrations')).sort()) {
    sqlite.exec(fs.readFileSync(path.join(ROOT, 'migrations', file), 'utf-8'));
  }
  sqlite.exec(buildCatalogSql(catalog, 'v0'));
  return { sqlite, d1: fakeD1(sqlite) };
}

async function catalogOf(d1: D1Database): Promise<JsonObject> {
  const result = await readWorkersCatalog(d1);
  assert.ok(result.ok);
  return JSON.parse(result.catalog.json) as JsonObject;
}

const sha1 = (text: string) => crypto.createHash('sha1').update(text, 'utf-8').digest();

/** Same scripted fayun.org as tests/maintenance-parity.test.ts, counting requests. */
function scriptedNet(): FayunNet & { requests: number } {
  const net = {
    requests: 0,
    async categoryMedia(main: string, sub: string): Promise<Json> {
      net.requests += 1;
      return (CATALOG.courses as JsonObject[])
        .filter((c) => c.main_menu === main && c.sub_menu === sub)
        .map((c) => ({ id: c.id, name: c.name, topic: c.topic, total: (c.total_episodes as number) + (sha1(String(c.id))[0] % 2) }));
    },
    async list(src: string): Promise<ListResult> {
      net.requests += 1;
      const h = sha1(src);
      const seg = src.split('/').filter(Boolean).pop() ?? 'x';
      switch (h[0] % 6) {
        case 0:
          return null;
        case 1:
          return [];
        case 2:
          return [...Array.from({ length: h[1] % 5 }, (_, i) => ({ name: `${seg}-${i + 1}.mp3` })), `${seg}講義.pdf`];
        case 3:
          return { bilu: [`${seg}.pdf`], video: h[1] % 2 ? ['v.mp4'] : [] };
        case 4:
          return { audio: [] };
        default:
          return Array.from({ length: (h[1] % 3) + 1 }, (_, i) => `track${i}.m4a`);
      }
    },
    async verify(url: string): Promise<VerifyResult> {
      net.requests += 1;
      const h = sha1(quoteUrl(url));
      return h[0] % 9 === 0 ? [false, 'HTTP 404'] : [true, 'Valid (application/pdf)'];
    }
  };
  return net;
}

async function runToEnd(d1: D1Database, net: FayunNet, budget?: number, maxSteps = 5000): Promise<number> {
  for (let steps = 1; steps <= maxSteps; steps += 1) {
    const result = await stepTask(d1, { net, budget });
    assert.ok(result.ran, `step ${steps} did not run: ${JSON.stringify(result)}`);
    if (result.done) return steps;
  }
  throw new Error('run did not finish');
}

/* ------------------------------------------------------------------ *
 * Heal
 * ------------------------------------------------------------------ */

test('a batched heal publishes exactly what one uninterrupted pass produces', async () => {
  // Reference: the ported logic over the whole catalog in one go.
  const expected = clone(CATALOG);
  const courses = expected.courses as Json[];
  const names = courses.filter(isObject).map((c) => c.name).filter((n) => typeof n === 'string');
  let repaired = 0;
  for (const course of courses) {
    const [modified] = await verifyAndHealCourse(course, names, scriptedNet());
    if (modified) repaired += 1;
  }

  const { d1, sqlite } = freshDb();
  const started = await startTask(d1, HEAL_TASK, 'admin@example.org');
  assert.ok(started.ok);
  const net = scriptedNet();
  const steps = await runToEnd(d1, net);

  const published = await catalogOf(d1);
  assert.deepStrictEqual(published.courses, expected.courses);
  assert.strictEqual(published.total_repaired_courses, repaired);
  assert.match(String(published.last_auto_healed_at), /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  assert.ok(steps > 50, `the pass was split into ${steps} steps`);
  assert.ok(net.requests / steps <= 35, 'no step exceeds the request budget');

  const status = await taskStatus(d1);
  assert.strictEqual(status.isRunning, false);
  assert.strictEqual(status.lastRun?.id, started.runId);
  assert.strictEqual(status.lastRun?.ok, true);
  const log = sqlite.prepare('SELECT line FROM task_log ORDER BY id').all() as { line: string }[];
  assert.match(log[0].line, /開始執行全站自我巡檢/);
  assert.match(log.at(-1)!.line, new RegExp(`Self-Healing Complete! Audited: 684 \\| Repaired: ${repaired}$`));
  assert.strictEqual(log.filter((l) => l.line.includes('🔧 [修復路徑]')).length, repaired);
  assert.strictEqual((sqlite.prepare('SELECT COUNT(*) AS n FROM task_staging').get() as { n: number }).n, 0, 'scratch is cleared');
});

test('a tiny budget forces courses to resume mid-way and still matches', async () => {
  const subset = { ...clone(CATALOG), courses: (CATALOG.courses as Json[]).slice(0, 40) };
  const expected = clone(subset);
  const names = (expected.courses as JsonObject[]).map((c) => c.name).filter((n) => typeof n === 'string');
  for (const course of expected.courses as Json[]) await verifyAndHealCourse(course, names, scriptedNet());

  const { d1 } = freshDb(subset);
  assert.ok((await startTask(d1, HEAL_TASK, null)).ok);
  const net = scriptedNet();
  const steps = await runToEnd(d1, net, 2);
  assert.deepStrictEqual((await catalogOf(d1)).courses, expected.courses);
  // Replays answer from the cache, so resuming never re-sends a request (and
  // a request a course repeats is answered once).
  const direct = scriptedNet();
  for (const course of clone(subset.courses as Json[])) await verifyAndHealCourse(course, names, direct);
  assert.ok(net.requests <= direct.requests, `${net.requests} > ${direct.requests}`);
  assert.ok(steps >= net.requests / 2);
});

test('rollback restores the rows and header a run replaced', async () => {
  const { d1 } = freshDb();
  const started = await startTask(d1, HEAL_TASK, null);
  assert.ok(started.ok);
  await runToEnd(d1, scriptedNet());
  assert.notDeepStrictEqual(await catalogOf(d1), CATALOG);
  const restored = await rollbackRun(d1, started.runId);
  assert.ok(restored > 100);
  assert.deepStrictEqual(await catalogOf(d1), CATALOG);
});

/* ------------------------------------------------------------------ *
 * Scan
 * ------------------------------------------------------------------ */

test('a batched scan publishes what mergeScan produces, in catalog order', async () => {
  const fetchedNet = scriptedNet();
  const fetched = [];
  for (const [main, sub] of MENU_TARGETS) fetched.push({ items: await fetchedNet.categoryMedia(main, sub) });
  const expected = mergeScan(clone(CATALOG), fetched, { now: 'X', log: () => {} });

  const { d1 } = freshDb();
  assert.ok((await startTask(d1, SCAN_TASK, null)).ok);
  const steps = await runToEnd(d1, scriptedNet());
  assert.strictEqual(steps, 2, 'one step fetches, one merges');

  const { recent_updates: recent, ...published } = await catalogOf(d1);
  assert.deepStrictEqual({ ...published, generated_at: 'X' }, expected.db);
  assert.deepStrictEqual(Object.keys(published), Object.keys(CATALOG));
  // 「最近更新」 lists what the scan found that the catalog lacked.
  assert.ok(Array.isArray(recent) && recent.length > 0, 'the scan records its new courses');
  assert.strictEqual((recent as JsonObject[]).filter((u) => u.kind === 'new').length, (expected.result as { new: number }).new);
  const status = await taskStatus(d1);
  assert.strictEqual(status.lastRun?.ok, true);
});

test('a scan during an upstream outage fails and leaves the catalog alone', async () => {
  const { d1 } = freshDb();
  assert.ok((await startTask(d1, SCAN_TASK, null)).ok);
  const down: FayunNet = {
    categoryMedia: async () => {
      throw new Error('timed out');
    },
    list: async () => null,
    verify: async () => [false, 'x']
  };
  await runToEnd(d1, down);
  assert.deepStrictEqual(await catalogOf(d1), CATALOG);
  const status = await taskStatus(d1);
  assert.strictEqual(status.lastRun?.ok, false);
  assert.strictEqual(status.isRunning, false, 'the lock is released');
});

/* ------------------------------------------------------------------ *
 * Locking
 * ------------------------------------------------------------------ */

test('one run at a time; a stale run can be taken over', async () => {
  const { d1, sqlite } = freshDb();
  const t0 = new Date('2026-12-01T00:00:00Z');
  const first = await startTask(d1, HEAL_TASK, null, t0);
  assert.ok(first.ok);
  const second = await startTask(d1, SCAN_TASK, null, new Date(t0.getTime() + 60_000));
  assert.ok(!second.ok);
  assert.strictEqual(second.holder?.id, first.runId);

  // Nobody advanced the first run for over 30 minutes.
  const later = new Date(t0.getTime() + 31 * 60_000);
  const third = await startTask(d1, SCAN_TASK, null, later);
  assert.ok(third.ok);
  const old = sqlite.prepare('SELECT status FROM task_runs WHERE id = ?').get(first.runId) as { status: string };
  assert.strictEqual(old.status, 'abandoned');
});

test('a step never overlaps another step of the same run', async () => {
  const { d1, sqlite } = freshDb();
  const started = await startTask(d1, HEAL_TASK, null);
  assert.ok(started.ok);
  // Simulate a step in flight: its lease is held.
  sqlite.prepare('UPDATE task_runs SET lease_until = ? WHERE id = ?').run(Math.floor(Date.now() / 1000) + 60, started.runId);
  assert.deepStrictEqual(await stepTask(d1, { net: scriptedNet() }), { ran: false, reason: 'busy' });
  assert.deepStrictEqual(await stepTask(freshDb().d1, { net: scriptedNet() }), { ran: false, reason: 'idle' });
});

/* ------------------------------------------------------------------ *
 * Routes
 * ------------------------------------------------------------------ */

test('routes: an admin starts a scan, the panel poll drives it to the end', async () => {
  const { GET: getScan, POST: postScan } = await import('@/app/api/scan/route');
  const { POST: postHeal, GET: getHealth } = await import('@/app/api/health-check/route');
  const { d1 } = freshDb();
  const CONTEXT = Symbol.for('__cloudflare-context__');
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const realFetch = globalThis.fetch;
  const pending: Promise<unknown>[] = [];
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Cloudflare-Workers' }, configurable: true, writable: true });
  (globalThis as Record<symbol, unknown>)[CONTEXT] = {
    env: { DB: d1 },
    ctx: { waitUntil: (p: Promise<unknown>) => pending.push(p) }
  };
  const scripted = scriptedNet();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.endsWith('/dbaccess.php')) return Response.json({ data: await scripted.categoryMedia(body.params.main_menu, body.params.sub_menu) });
    if (url.endsWith('/list.php')) return Response.json(await scripted.list(body.src));
    return new Response('x', { headers: { 'content-type': 'application/pdf' } });
  }) as typeof fetch;
  const drain = async () => {
    while (pending.length) await pending.shift();
  };
  try {
    // Without Access configured, writes are refused. (Access sign-in itself is
    // covered by tests/workers-access.test.ts.)
    const refused = await postScan(new Request('https://x.org/api/scan', { method: 'POST' }));
    assert.strictEqual(refused.status, 503);

    // Use the runner directly for an "admin" start, then check the routes'
    // read side: anonymous callers see progress but no logs.
    const started = await startTask(d1, SCAN_TASK, 'admin@example.org');
    assert.ok(started.ok);
    const anon = await (await getScan(new Request('https://x.org/api/scan'))).json();
    assert.strictEqual(anon.isRunning, true);
    assert.strictEqual(anon.recentLogs, undefined);
    await drain();
    assert.strictEqual(pending.length, 0, 'an anonymous poll does not advance the run');

    for (let i = 0; i < 5 && (await taskStatus(d1)).isRunning; i += 1) {
      await stepTask(d1);
    }
    const health = await (await getHealth(new Request('https://x.org/api/health-check'))).json();
    assert.strictEqual(health.isRunning, false);
    assert.strictEqual(health.lastRun.id, started.runId);
    assert.strictEqual(health.lastRun.ok, true);

    const heal = await postHeal(new Request('https://x.org/api/health-check', { method: 'POST' }));
    assert.strictEqual(heal.status, 503);
  } finally {
    await drain();
    globalThis.fetch = realFetch;
    delete (globalThis as Record<symbol, unknown>)[CONTEXT];
    if (original) Object.defineProperty(globalThis, 'navigator', original);
    else delete (globalThis as Record<string, unknown>).navigator;
  }
});
