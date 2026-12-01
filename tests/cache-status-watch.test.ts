import test from 'node:test';
import assert from 'node:assert';

import { CACHE_STATUS_DELAYS_MS, watchServerCache } from '@/lib/speedTester';

/**
 * Audit M1: the playing episode's server-cache status used to be polled every
 * 3 s for as long as it was not cached, which for videos over the cache cap
 * meant the whole lecture. The watcher checks a bounded number of times.
 */

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('stops after the schedule when the file never gets cached', async () => {
  let checks = 0;
  watchServerCache('/api/proxy?path=/a.mp4', () => assert.fail('never cached'), {
    delays: [1, 1, 1],
    check: async () => {
      checks += 1;
      return false;
    }
  });
  await wait(50);
  assert.strictEqual(checks, 4, 'one check now plus one per delay, then nothing');
});

test('reports success once and stops checking', async () => {
  let checks = 0;
  let cached = 0;
  watchServerCache('/api/proxy?path=/a.mp3', () => (cached += 1), {
    delays: [1, 1, 1, 1],
    check: async () => {
      checks += 1;
      return checks === 2;
    }
  });
  await wait(50);
  assert.strictEqual(cached, 1);
  assert.strictEqual(checks, 2);
});

test('stop() cancels pending checks', async () => {
  let checks = 0;
  const stop = watchServerCache('/x', () => {}, {
    delays: [5, 5],
    check: async () => {
      checks += 1;
      return false;
    }
  });
  stop();
  await wait(30);
  assert.ok(checks <= 1);
});

test('the default schedule is a handful of checks over about a minute and a half', () => {
  assert.ok(CACHE_STATUS_DELAYS_MS.length <= 6);
  const total = CACHE_STATUS_DELAYS_MS.reduce((a, b) => a + b, 0);
  assert.ok(total >= 60_000 && total <= 120_000);
});
