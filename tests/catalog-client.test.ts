import './helpers/isolated-media-cache';

import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { EARLY_CATALOG_SCRIPT, isFreshResponse } from '../src/lib/catalogClient';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf-8');

test('P5: the HTML starts the catalog download on app pages only', () => {
  const asked = (pathname: string) => {
    const calls: unknown[][] = [];
    const window: Record<string, unknown> = {};
    const fetch = (...args: unknown[]) => {
      calls.push(args);
      return Promise.reject(new Error('offline'));
    };
    vm.runInNewContext(EARLY_CATALOG_SCRIPT, { window, location: { pathname }, fetch });
    return calls;
  };
  for (const p of ['/', '/course/97', '/course/97/ep/3', '/dir', '/dir/a/b']) {
    assert.strictEqual(JSON.stringify(asked(p)), '[["/api/courses",{"cache":"force-cache"}]]', p);
  }
  for (const p of ['/foo', '/directory', '/admin/access']) assert.strictEqual(asked(p).length, 0, p);
});

test('P5: only a copy older than a minute is checked with the server', () => {
  const now = Date.parse('2026-12-22T01:00:00Z');
  const dated = (date?: string) => new Response('{}', { headers: date ? { date } : {} });
  assert.ok(isFreshResponse(dated('Tue, 22 Dec 2026 00:59:30 GMT'), now));
  assert.ok(!isFreshResponse(dated('Mon, 21 Dec 2026 01:00:00 GMT'), now));
  assert.ok(!isFreshResponse(dated(), now));
});

test('P5: the page does not carry the catalog in its own JavaScript', () => {
  assert.doesNotMatch(read('src/app/page.tsx'), /courses_db/);
  // Dynamic import: a separate file, downloaded only when the API is down.
  assert.match(read('src/lib/catalogClient.ts'), /await import\('@\/data\/courses_db\.json'\)/);
});
