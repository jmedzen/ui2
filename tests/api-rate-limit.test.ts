import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';

import {
  EDGE_LIMIT_SYNC,
  HOUR_LIMIT_SYNC,
  EDGE_LIMIT_WRITE,
  MEMORY_LIMIT_SYNC,
  MEMORY_LIMIT_GET,
  MEMORY_LIMIT_WRITE,
  MEMORY_WINDOW_MS,
  apiRateLimit,
  resetApiRateLimit
} from '@/lib/apiRateLimit';

const req = (path: string, ip: string | null, method = 'GET') =>
  new Request(`https://ui2.example${path}`, { method, headers: ip ? { 'cf-connecting-ip': ip } : {} });

function memoryCache() {
  const m = new Map<string, string>();
  return {
    match: async (k: Request | string) => {
      const v = m.get(String(k));
      return v === undefined ? undefined : new Response(v);
    },
    put: async (k: Request | string, r: Response) => void m.set(String(k), await r.text())
  };
}

test('S4: GETs past the per-IP limit get 429; other IPs and pages are untouched', async () => {
  resetApiRateLimit();
  const now = 1_000_000;
  for (let i = 0; i < MEMORY_LIMIT_GET; i += 1) assert.strictEqual(await apiRateLimit(req('/api/courses', '1.1.1.1'), { now }), null);
  const refused = await apiRateLimit(req('/api/courses', '1.1.1.1'), { now });
  assert.strictEqual(refused?.status, 429);
  assert.strictEqual(refused?.headers.get('retry-after'), '10');
  assert.strictEqual((await refused!.json()).code, 'RATE_LIMITED');
  assert.strictEqual(await apiRateLimit(req('/api/courses', '2.2.2.2'), { now }), null);
  assert.strictEqual(await apiRateLimit(req('/course/1', '1.1.1.1'), { now }), null, 'pages are not limited');
  assert.strictEqual(await apiRateLimit(req('/api/courses', null), { now }), null, 'no edge IP, no bucket');
  // The window resets.
  assert.strictEqual(await apiRateLimit(req('/api/courses', '1.1.1.1'), { now: now + MEMORY_WINDOW_MS }), null);
});

test('S4: writes have a tighter in-memory limit, sync tighter still', async () => {
  resetApiRateLimit();
  const now = 2_000_000;
  for (let i = 0; i < MEMORY_LIMIT_WRITE; i += 1) {
    assert.strictEqual(await apiRateLimit(req('/api/stats', '3.3.3.3', 'POST'), { now, edgeCache: null }), null);
  }
  assert.strictEqual((await apiRateLimit(req('/api/stats', '3.3.3.3', 'POST'), { now, edgeCache: null }))?.status, 429);
  for (let i = 0; i < MEMORY_LIMIT_SYNC; i += 1) {
    assert.strictEqual(await apiRateLimit(req('/api/sync', '3.3.3.3', 'POST'), { now, edgeCache: null }), null, 'own bucket');
  }
  assert.strictEqual((await apiRateLimit(req('/api/sync', '3.3.3.3', 'POST'), { now, edgeCache: null }))?.status, 429);
});

test('S4: sync allows 4 a minute per IP across isolates, then 429 until the next minute', async () => {
  const cache = memoryCache();
  const start = 60_000 * 1000;
  let now = start;
  for (let i = 0; i < EDGE_LIMIT_SYNC; i += 1) {
    if (i % MEMORY_LIMIT_SYNC === 0) resetApiRateLimit();
    assert.strictEqual(await apiRateLimit(req('/api/sync', '6.6.6.6', 'POST'), { now, edgeCache: cache }), null);
    now += 100;
  }
  resetApiRateLimit();
  assert.strictEqual((await apiRateLimit(req('/api/sync', '6.6.6.6', 'POST'), { now, edgeCache: cache }))?.status, 429);
  assert.strictEqual(await apiRateLimit(req('/api/sync', '6.6.6.6', 'POST'), { now: start + 60_000, edgeCache: cache }), null);
});

test('S4: writes are also counted in the shared Cache API, across isolates', async () => {
  const cache = memoryCache();
  let now = 3_000_000;
  let refused: Response | null = null;
  // Each 10 s window resets the in-memory count (as a fresh isolate would), the edge count keeps going.
  for (let i = 0; i < EDGE_LIMIT_WRITE + 1 && !refused; i += 1) {
    if (i % MEMORY_LIMIT_WRITE === 0) resetApiRateLimit();
    refused = await apiRateLimit(req('/api/stats', '4.4.4.4', 'POST'), { now, edgeCache: cache });
    now += 10;
  }
  assert.strictEqual(refused?.status, 429);
  assert.strictEqual(refused?.headers.get('retry-after'), '60');
});

test('S4: a failing cache never fails the request', async () => {
  resetApiRateLimit();
  const broken = { match: async () => { throw new Error('down'); }, put: async () => {} };
  assert.strictEqual(await apiRateLimit(req('/api/sync', '5.5.5.5', 'POST'), { edgeCache: broken }), null);
});

test('S4: the Worker entry applies the limit before the app', () => {
  const src = fs.readFileSync('worker.ts', 'utf-8');
  assert.match(src, /const limited = await apiRateLimit\(request\);/);
  // The limit answers first; the fast paths and OpenNext only run after it.
  assert.match(src, /if \(limited\) return limited;/);
  assert.ok(src.indexOf('if (limited) return limited;') < src.indexOf('workersFastPath(request'));
});

test('S4: sync also stops at 40 an hour per IP, even when spread out', async () => {
  const cache = memoryCache();
  const start = 3600_000 * 500;
  let refused: Response | null = null;
  let allowed = 0;
  // One call every 20 s: always under the per-minute limit.
  for (let i = 0; i < 180 && !refused; i += 1) {
    resetApiRateLimit();
    refused = await apiRateLimit(req('/api/sync', '7.7.7.7', 'POST'), { now: start + i * 20_000, edgeCache: cache });
    if (!refused) allowed += 1;
  }
  assert.strictEqual(allowed, HOUR_LIMIT_SYNC);
  assert.strictEqual(refused?.status, 429);
  assert.strictEqual(refused?.headers.get('retry-after'), String(3600 - HOUR_LIMIT_SYNC * 20));
});

test('S4: normal auto sync (a pull and a push every 5 minutes, all hour) is never refused', async () => {
  const { AUTO_SYNC_INTERVAL_MS } = await import('@/lib/learningSync');
  assert.strictEqual(AUTO_SYNC_INTERVAL_MS, 5 * 60 * 1000);
  const cache = memoryCache();
  const start = 3600_000 * 600;
  for (let minute = 0; minute < 60; minute += 5) {
    resetApiRateLimit();
    for (const offset of [0, 300]) {
      assert.strictEqual(await apiRateLimit(req('/api/sync', '8.8.8.8', 'POST'), { now: start + minute * 60_000 + offset, edgeCache: cache }), null);
    }
  }
});

test('POST /api/list-files counts as a read, so one course page cannot lock its lists', async () => {
  const now = 1_700_000_000_000;
  // A course page probes many folders at once; well over the 5-writes limit.
  for (let i = 0; i < 40; i++) {
    assert.strictEqual(
      await apiRateLimit(req('/api/list-files', '9.9.9.9', 'POST'), { now: now + i * 10, edgeCache: null }),
      null,
      `list-files #${i + 1} refused`
    );
  }
  // And it does not eat into the write budget of the same client.
  for (let i = 0; i < 5; i++) {
    assert.strictEqual(await apiRateLimit(req('/api/stats', '9.9.9.9', 'POST'), { now, edgeCache: null }), null);
  }
});
