import test from 'node:test';
import assert from 'node:assert';
import { isSavedOffline, proxyMediaUrl } from '../src/lib/offlineMedia';

test('offline URLs match the proxy URL the player requests', () => {
  const direct = '/api/proxy?path=%E8%AC%9B%E8%A8%98%2F01.mp3';
  assert.equal(proxyMediaUrl(direct), direct);
  assert.equal(proxyMediaUrl('講記/01.mp3'), direct);
  assert.ok(isSavedOffline('講記/01.mp3', new Set([direct])));
  assert.ok(!isSavedOffline('講記/02.mp3', new Set([direct])));
});

test('audit M7: the page-side trim matches the worker (automatic copies first, then saved)', async () => {
  const { entriesToEvict } = await import('../src/lib/offlineMedia');
  const entries = [
    { key: 's1', bytes: 10, saved: true },
    { key: 'a1', bytes: 10, saved: false },
    { key: 's2', bytes: 10, saved: true },
    { key: 'a2', bytes: 10, saved: false }
  ];
  assert.deepEqual(entriesToEvict(entries, 3, 1000), ['a1']);
  assert.deepEqual(entriesToEvict(entries, 60, 25), ['a1', 'a2']);
  assert.deepEqual(entriesToEvict(entries, 1, 1000), ['a1', 'a2', 's1']);
  assert.deepEqual(entriesToEvict(entries, 60, 1000), []);
});

test('audit M6: a refused download is cancelled and not stored; a saved one is marked', async () => {
  const { saveForOffline } = await import('../src/lib/offlineMedia');
  const stored = new Map<string, Response>();
  const cache = {
    match: async (u: string) => stored.get(u),
    put: async (u: string, r: Response) => void stored.set(u, r),
    keys: async () => [...stored.keys()].map((u) => new Request(u)),
    delete: async (r: Request) => stored.delete(r.url)
  };
  let cancelled = 0;
  const body = () =>
    new ReadableStream({
      pull(c) {
        c.enqueue(new Uint8Array(1));
      },
      cancel() {
        cancelled += 1;
      }
    });
  const g = globalThis as Record<string, unknown>;
  const saved = { window: g.window, caches: g.caches, fetch: g.fetch };
  g.window = { location: { href: 'https://ui2.test/' }, caches: {} };
  g.caches = { open: async () => cache };
  g.fetch = async (url: string) =>
    url.includes('big')
      ? new Response(body(), { status: 200, headers: { 'content-length': String(500 * 1024 * 1024) } })
      : url.includes('nolen')
        ? new Response(body(), { status: 200 })
        : new Response('ok', { status: 200, headers: { 'content-length': '2' } });
  try {
    const result = await saveForOffline(['/a/big.mp3', '/a/nolen.mp3', '/a/ok.mp3']);
    assert.deepEqual(result, { saved: 1, failed: 2 });
    assert.equal(cancelled, 2);
    const [only] = [...stored.values()];
    assert.equal(stored.size, 1);
    assert.equal(only.headers.get('x-offline-saved'), '1');
  } finally {
    Object.assign(g, saved);
  }
});
