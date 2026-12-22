import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';

import { publicRunRecord, STEP_HARD_MS, STEP_WALL_MS } from '@/lib/maintenance/runner';
import { isDefinitiveFailure, verifyAndHealCourse } from '@/lib/maintenance/heal';
import { createFayunNet, type FayunNet } from '@/lib/maintenance/fayun';
import type { JsonObject } from '@/lib/maintenance/py';

const read = (p: string) => fs.readFileSync(p, 'utf-8');

test('S8: production documents carry HSTS, without includeSubDomains', () => {
  const src = read('src/lib/documentHeaders.ts');
  assert.match(src, /'Strict-Transport-Security', 'max-age=31536000'/);
  assert.doesNotMatch(src, /'max-age=\d+; includeSubDomains/);
});

test('S9: refused admin requests are audited, with a per-isolate cap', () => {
  const src = read('src/lib/adminGate.ts');
  assert.match(src, /appendAdminAudit\('admin_denied'/);
  assert.match(src, /DENIAL_AUDIT_MAX_PER_WINDOW = 10/);
});

test('S10: the public run record drops error details', () => {
  const record = {
    id: 'r1',
    task: 'Scan',
    ok: false,
    finishedAt: '2026-12-01T00:00:00.000Z',
    code: 1,
    signal: null,
    error: 'D1_ERROR: internal detail'
  };
  assert.deepStrictEqual(publicRunRecord(record), {
    id: 'r1',
    task: 'Scan',
    ok: false,
    finishedAt: '2026-12-01T00:00:00.000Z',
    code: 1,
    signal: null
  });
  assert.strictEqual(publicRunRecord(null), null);
});

test('B3: a timeout or 5xx keeps the PDF; only 404/410 or the HTML fallback replace it', async () => {
  assert.ok(isDefinitiveFailure('HTTP 404'));
  assert.ok(isDefinitiveFailure('HTTP 410'));
  assert.ok(isDefinitiveFailure('Returned HTML SPA fallback page'));
  assert.ok(!isDefinitiveFailure('HTTP 503'));
  assert.ok(!isDefinitiveFailure('The operation was aborted due to timeout'));

  const heal = async (reason: string) => {
    const course: JsonObject = {
      name: '金剛經',
      lecture_path: '/ftpadmin/經/bilu',
      pdfs: [{ num: 1, filename: 'old.pdf', url: 'https://www.fayun.org/ftpadmin/經/bilu/old.pdf' }]
    };
    const net: FayunNet = {
      categoryMedia: async () => [],
      list: async () => ['new.pdf'],
      verify: async (url) => (url.includes('old.pdf') ? [false, reason] : [true, 'Valid (application/pdf)'])
    };
    const [modified, notes] = await verifyAndHealCourse(course, [], net);
    return { modified, notes, files: (course.pdfs as JsonObject[]).map((p) => p.filename) };
  };

  const slow = await heal('The operation was aborted due to timeout');
  assert.deepStrictEqual(slow.files, ['old.pdf']);
  assert.match(slow.notes, /inconclusive/);
  assert.deepStrictEqual((await heal('HTTP 502')).files, ['old.pdf']);
  assert.deepStrictEqual((await heal('HTTP 404')).files, ['new.pdf']);
});

test('B4: steps stop new requests at 15 s and every request ends before waitUntil does', async () => {
  assert.ok(STEP_WALL_MS <= 15_000 && STEP_HARD_MS < 30_000);
  const g = globalThis as { fetch: typeof fetch };
  const original = g.fetch;
  // An upstream that never answers: only the timeout ends the request.
  g.fetch = ((_url: string, init?: RequestInit) =>
    new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)))) as typeof fetch;
  // AbortSignal.timeout does not hold the event loop open; this does.
  const keepAlive = setInterval(() => {}, 1_000);
  try {
    const net = createFayunNet(Date.now() + 50, 10);
    const started = Date.now();
    const [ok] = await net.verify('https://www.fayun.org/ftpadmin/a.pdf');
    assert.strictEqual(ok, false);
    assert.strictEqual(await net.list('/ftpadmin/a'), null);
    assert.ok(Date.now() - started < 1_000, 'clamped to the step deadline, not the 8 s / 10 s defaults');
  } finally {
    clearInterval(keepAlive);
    g.fetch = original;
  }
});
