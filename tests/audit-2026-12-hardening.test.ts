import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';

import { publicRunRecord } from '@/lib/maintenance/runner';

const read = (p: string) => fs.readFileSync(p, 'utf-8');

test('S8: production documents carry HSTS, without includeSubDomains', () => {
  const src = read('src/proxy.ts');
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
