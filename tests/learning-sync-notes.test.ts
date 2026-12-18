import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';

import type { D1Database, D1PreparedStatement } from '@/lib/platform';
import { POST as syncPost } from '@/app/api/sync/route';
import { POST as statsPost } from '@/app/api/stats/route';
import { MAX_SYNC_BYTES, generateSyncCode, isValidSyncCode, normalizeSyncCode } from '@/lib/syncCode';
import { pruneSyncVaults } from '@/lib/syncStore';
import { hashData } from '@/lib/learningSync';
import {
  NOTES_KEY,
  addNote,
  deleteNote,
  notesForCourse,
  notesToMarkdown,
  readNoteMap,
  updateNoteText
} from '@/lib/studyNotes';
import { mergeLearningValue } from '@/lib/learningBackup';
import type { SafeStorage } from '@/lib/playbackStore';

const CONTEXT = Symbol.for('__cloudflare-context__');

function fakeD1(db: DatabaseSync): D1Database {
  const prepare = (query: string, params: unknown[] = []): D1PreparedStatement => ({
    bind: (...values: unknown[]) => prepare(query, values),
    first: async <T>() => (db.prepare(query).get(...(params as never[])) as T | undefined) ?? null,
    all: async <T>() => ({ results: db.prepare(query).all(...(params as never[])) as T[] }),
    run: async () => {
      const r = db.prepare(query).run(...(params as never[]));
      return { meta: { changes: Number(r.changes) } };
    }
  });
  return { prepare: (q) => prepare(q), batch: async () => [] };
}

function withD1<T>(fn: (db: DatabaseSync) => Promise<T>): Promise<T> {
  const db = new DatabaseSync(':memory:');
  for (const file of ['0005_usage_stats.sql', '0006_learning_sync.sql', '0007_sync_limits.sql']) {
    db.exec(fs.readFileSync(path.join(process.cwd(), 'migrations', file), 'utf-8'));
  }
  const g = globalThis as Record<symbol, unknown>;
  g[CONTEXT] = { env: { DB: fakeD1(db) } };
  return fn(db).finally(() => {
    delete g[CONTEXT];
    db.close();
  });
}

function post(body: unknown): Request {
  return new Request('https://ui2.example/api/sync', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
}

test('sync codes: generated codes validate, typed codes are normalised', () => {
  for (let i = 0; i < 50; i += 1) assert.ok(isValidSyncCode(generateSyncCode()));
  assert.equal(normalizeSyncCode('abcd efgh jkmn pqrs'), 'ABCD-EFGH-JKMN-PQRS');
  assert.ok(!isValidSyncCode('ABCD-EFGH-JKMN-PQR0'), '0 is not in the alphabet');
});

test('sync route: create, pull, compare-and-swap, delete', async () => {
  await withD1(async (db) => {
    const code = generateSyncCode();
    let res = await syncPost(post({ op: 'pull', code }));
    assert.deepEqual(await res.json(), { exists: false });

    res = await syncPost(post({ op: 'push', code, data: { fayun_progress_v1: '{}' } }));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).version, 1);

    const row = db.prepare('SELECT id FROM sync_vault').get() as { id: string };
    assert.ok(!row.id.includes(code.slice(0, 4)), 'the code itself is not stored');

    res = await syncPost(post({ op: 'pull', code }));
    const pulled = await res.json();
    assert.equal(pulled.exists, true);
    assert.deepEqual(pulled.data, { fayun_progress_v1: '{}' });

    // Stale version: refused.
    res = await syncPost(post({ op: 'push', code, data: { fayun_x: '1' }, version: 0 }));
    assert.equal(res.status, 409);

    // Right version but too soon after the last write.
    res = await syncPost(post({ op: 'push', code, data: { fayun_x: '1' }, version: 1 }));
    assert.equal(res.status, 429);
    db.prepare('UPDATE sync_vault SET updated_at = 0').run();
    res = await syncPost(post({ op: 'push', code, data: { fayun_x: '1' }, version: 1 }));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).version, 2);

    res = await syncPost(post({ op: 'push', code, data: { evil: '1' }, version: 2 }));
    assert.equal(res.status, 400, 'only fayun_ keys');

    res = await syncPost(post({ op: 'delete', code }));
    assert.equal(res.status, 200);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM sync_vault').get() as { n: number }).n, 0);

    res = await syncPost(post({ op: 'pull', code: 'nope' }));
    assert.equal(res.status, 400);
  });
});

test('sync limits: daily creations, total vaults, byte size, 90-day cleanup (audit S1)', async () => {
  await withD1(async (db) => {
    const g = globalThis as Record<symbol, { env: Record<string, unknown> }>;
    g[CONTEXT].env.SYNC_MAX_NEW_PER_DAY = '2';
    g[CONTEXT].env.SYNC_MAX_VAULTS = '3';
    const data = { fayun_x: '1' };
    assert.equal((await syncPost(post({ op: 'push', code: generateSyncCode(), data }))).status, 200);
    assert.equal((await syncPost(post({ op: 'push', code: generateSyncCode(), data }))).status, 200);
    let res = await syncPost(post({ op: 'push', code: generateSyncCode(), data }));
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, 'SYNC_DAILY_LIMIT');

    g[CONTEXT].env.SYNC_MAX_NEW_PER_DAY = '100';
    assert.equal((await syncPost(post({ op: 'push', code: generateSyncCode(), data }))).status, 200);
    res = await syncPost(post({ op: 'push', code: generateSyncCode(), data }));
    assert.equal((await res.json()).code, 'SYNC_FULL');

    // Size is counted in UTF-8 bytes: Chinese text is three bytes a character.
    const chinese = '經'.repeat(Math.ceil(MAX_SYNC_BYTES / 3) + 10);
    db.prepare('DELETE FROM sync_vault').run();
    res = await syncPost(post({ op: 'push', code: generateSyncCode(), data: { fayun_notes: chinese } }));
    assert.equal(res.status, 413);

    // Pulls refresh last_seen at most once a day; unused vaults go after 90 days.
    const keep = generateSyncCode();
    const drop = generateSyncCode();
    await syncPost(post({ op: 'push', code: keep, data }));
    await syncPost(post({ op: 'push', code: drop, data }));
    const old = Date.now() - 100 * 86_400_000;
    db.prepare('UPDATE sync_vault SET last_seen = ?').run(old);
    await syncPost(post({ op: 'pull', code: keep }));
    await pruneSyncVaults(fakeD1(db), 90);
    assert.equal((await (await syncPost(post({ op: 'pull', code: keep }))).json()).exists, true);
    assert.equal((await (await syncPost(post({ op: 'pull', code: drop }))).json()).exists, false);
  });
});

test('N1: one IP may create only a few vaults a day; abandoned new vaults go after 7 days', async () => {
  await withD1(async (db) => {
    const store = new Map<string, string>();
    const g = globalThis as { caches?: unknown };
    const original = g.caches;
    g.caches = {
      default: {
        match: async (k: string) => (store.has(k) ? new Response(store.get(k)) : undefined),
        put: async (k: string, r: Response) => void store.set(k, await r.text())
      }
    };
    try {
      const from = (ip: string, body: unknown) =>
        syncPost(
          new Request('https://ui2.example/api/sync', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
            body: JSON.stringify(body)
          })
        );
      const data = { fayun_x: '1' };
      for (let i = 0; i < 3; i += 1) assert.equal((await from('9.9.9.9', { op: 'push', code: generateSyncCode(), data })).status, 200);
      const refused = await from('9.9.9.9', { op: 'push', code: generateSyncCode(), data });
      assert.equal(refused.status, 429);
      assert.equal((await refused.json()).code, 'SYNC_IP_DAILY_LIMIT');
      assert.equal((await from('9.9.9.10', { op: 'push', code: generateSyncCode(), data })).status, 200, 'another IP');
      assert.equal((db.prepare('SELECT COUNT(*) AS n FROM sync_vault').get() as { n: number }).n, 4);
    } finally {
      g.caches = original;
    }

    // Cleanup: a vault never written after creation and unused for 7 days goes;
    // one that was written again, or used recently, stays.
    db.prepare('DELETE FROM sync_vault').run();
    const abandoned = generateSyncCode();
    const used = generateSyncCode();
    const fresh = generateSyncCode();
    for (const code of [abandoned, used, fresh]) await syncPost(post({ op: 'push', code, data: { fayun_x: '1' } }));
    db.prepare('UPDATE sync_vault SET updated_at = 0').run();
    await syncPost(post({ op: 'push', code: used, data: { fayun_x: '2' }, version: 1 }));
    const eightDaysAgo = Date.now() - 8 * 86_400_000;
    db.prepare('UPDATE sync_vault SET last_seen = ?').run(eightDaysAgo);
    db.prepare('UPDATE sync_vault SET last_seen = ? WHERE version = 1 AND rowid = (SELECT MAX(rowid) FROM sync_vault)').run(Date.now());
    await pruneSyncVaults(fakeD1(db), 90);
    const exists = async (code: string) => (await (await syncPost(post({ op: 'pull', code }))).json()).exists;
    assert.equal(await exists(abandoned), false);
    assert.equal(await exists(used), true);
    assert.equal(await exists(fresh), true);
  });
});

test('sync route without D1 answers 503', async () => {
  const res = await syncPost(post({ op: 'pull', code: generateSyncCode() }));
  assert.equal(res.status, 503);
});

test('stats route counts known events per day and rejects others', async () => {
  await withD1(async (db) => {
    const send = (e: unknown) =>
      statsPost(new Request('https://ui2.example/api/stats', { method: 'POST', body: JSON.stringify({ e }) }));
    assert.equal((await send('visit')).status, 204);
    assert.equal((await send('visit')).status, 204);
    assert.equal((await send('resume_home')).status, 204);
    assert.equal((await send('bogus')).status, 400);
    const rows = db.prepare('SELECT event, count FROM usage_daily ORDER BY event').all() as { event: string; count: number }[];
    assert.deepEqual(rows.map((r) => [r.event, r.count]), [['resume_home', 1], ['visit', 2]]);
    const cross = await statsPost(
      new Request('https://ui2.example/api/stats', {
        method: 'POST',
        headers: { 'sec-fetch-site': 'cross-site' },
        body: JSON.stringify({ e: 'visit' })
      })
    );
    assert.equal(cross.status, 403);
  });
});

test('hashData is order-independent and change-sensitive', () => {
  assert.equal(hashData({ a: '1', b: '2' }), hashData({ b: '2', a: '1' }));
  assert.notEqual(hashData({ a: '1' }), hashData({ a: '2' }));
});

function memoryStorage(): SafeStorage {
  const data: Record<string, string> = {};
  return {
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => {
      data[k] = v;
    }
  };
}

test('notes: add, edit, delete leaves a tombstone, markdown export', () => {
  const s = memoryStorage();
  const a = addNote({ courseId: 5, courseName: '金剛經', episode: '02.mp3', episodeIndex: 1, t: 125.7, text: '無住生心' }, s, 1000);
  addNote({ courseId: 5, courseName: '金剛經', episode: '01.mp3', episodeIndex: 0, t: 30, text: '' }, s, 2000);
  updateNoteText(a.id, '應無所住而生其心', s, 3000);
  let map = readNoteMap(s);
  assert.equal(map[a.id].text, '應無所住而生其心');
  assert.equal(map[a.id].t, 125);
  const ordered = notesForCourse(Object.values(map), 5);
  assert.deepEqual(ordered.map((n) => n.episodeIndex), [0, 1]);
  const md = notesToMarkdown(Object.values(map));
  assert.match(md, /## 金剛經/);
  assert.match(md, /\*\*2:05\*\*　應無所住而生其心/);
  assert.match(md, /（書籤）/);

  deleteNote(a.id, s, 4000);
  map = readNoteMap(s);
  assert.equal(map[a.id].deleted, true);
  assert.equal(map[a.id].text, '');

  // A sync with an older copy of the note does not bring it back.
  const older = JSON.stringify({ [a.id]: { ...map[a.id], deleted: false, text: 'old', at: 3000 } });
  const merged = JSON.parse(mergeLearningValue(NOTES_KEY, s.getItem(NOTES_KEY), older) as string);
  assert.equal(merged[a.id].deleted, true);
});
