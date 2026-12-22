import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { D1Database, D1PreparedStatement, R2Bucket, R2ObjectBody, R2ObjectInfo, WorkersEnv } from '@/lib/platform';
import { getCacheFilePath } from '@/lib/serverMediaCache';
import { findShellHtml, headersFile } from '../scripts/cf-static-shell';
import { mediaCacheFileName } from '@/lib/proxyTarget';
import { catalogEtag } from '@/lib/workersCatalog';
import { isShellPath, resetFastPathBudgets, workersFastPath } from '@/lib/workersFastPath';

/**
 * Worker fast paths (Free plan CPU fix, 2026-12): media, catalog and
 * directory listings answered in worker.ts before OpenNext, with native
 * bodies. R2 is an in-memory bucket, D1 is node:sqlite with the real
 * migrations, the Cache API is a Map, and fayun.org is a stubbed fetch.
 */

const ROOT = process.cwd();
const UPSTREAM = 'https://www.fayun.org/ftpadmin/media/test/audio/lecture-1.m4a';

class MemoryBucket implements R2Bucket {
  objects = new Map<string, Uint8Array>();
  async head(key: string): Promise<R2ObjectInfo | null> {
    const o = this.objects.get(key);
    return o ? { key, size: o.length } : null;
  }
  async get(key: string, options?: { range?: { offset: number; length: number } }): Promise<R2ObjectBody | null> {
    const o = this.objects.get(key);
    if (!o) return null;
    const data = options?.range ? o.slice(options.range.offset, options.range.offset + options.range.length) : o;
    return { key, size: o.length, body: new Response(data as BodyInit).body! };
  }
  async put(): Promise<R2ObjectInfo | null> {
    throw new Error('the fast path never writes R2');
  }
  async delete(): Promise<void> {}
}

function fakeD1(db: DatabaseSync): D1Database {
  const prepare = (query: string, params: unknown[] = []): D1PreparedStatement => ({
    bind: (...values: unknown[]) => prepare(query, values),
    first: async <T>() => (db.prepare(query).get(...(params as never[])) as T | undefined) ?? null,
    all: async <T>() => ({ results: db.prepare(query).all(...(params as never[])) as T[] }),
    run: async () => db.prepare(query).run(...(params as never[]))
  });
  return { prepare: (q) => prepare(q), batch: async (stmts) => Promise.all(stmts.map((s) => s.run())) };
}

function migratedDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  for (const file of fs.readdirSync(path.join(ROOT, 'migrations')).sort()) {
    db.exec(fs.readFileSync(path.join(ROOT, 'migrations', file), 'utf-8'));
  }
  return db;
}

class MapCache {
  store = new Map<string, { body: string; headers: [string, string][] }>();
  async match(key: string): Promise<Response | undefined> {
    const e = this.store.get(key);
    return e ? new Response(e.body, { headers: e.headers }) : undefined;
  }
  async put(key: string, response: Response): Promise<void> {
    this.store.set(key, { body: await response.text(), headers: [...response.headers] });
  }
}

const AUDIO = Uint8Array.from({ length: 4096 }, (_, i) => (i * 31 + 7) % 251);

interface Harness {
  env: WorkersEnv;
  bucket: MemoryBucket;
  db: DatabaseSync;
  cache: MapCache;
  calls: string[];
  pending: Promise<unknown>[];
  run(request: Request): Promise<Response | null>;
}

async function withWorkers<T>(upstream: (url: string, init?: RequestInit) => Response, fn: (h: Harness) => Promise<T>): Promise<T> {
  resetFastPathBudgets();
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const originalFetch = globalThis.fetch;
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Cloudflare-Workers' }, configurable: true, writable: true });
  const bucket = new MemoryBucket();
  const db = migratedDb();
  const cache = new MapCache();
  const calls: string[] = [];
  const pending: Promise<unknown>[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    return upstream(url, init);
  }) as typeof fetch;
  const env: WorkersEnv = { DB: fakeD1(db), MEDIA: bucket, MEDIA_CACHE: 'on' };
  const h: Harness = {
    env,
    bucket,
    db,
    cache,
    calls,
    pending,
    run: (request) => workersFastPath(request, env, { waitUntil: (p) => void pending.push(p) }, { edgeCache: cache })
  };
  try {
    return await fn(h);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
    else delete (globalThis as { navigator?: unknown }).navigator;
  }
}

const audioUpstream = () => (_url: string, init?: RequestInit) => {
  const range = new Headers(init?.headers).get('range');
  if (range === 'bytes=0-9') {
    return new Response(AUDIO.slice(0, 10), {
      status: 206,
      headers: { 'content-type': 'audio/mp4', 'content-range': `bytes 0-9/${AUDIO.length}`, 'content-length': '999' }
    });
  }
  return new Response(AUDIO as BodyInit, { headers: { 'content-type': 'audio/mp4', 'content-length': '999' } });
};

const proxyUrl = (query: string) => `https://ui2.example.org/api/proxy?${query}`;

test('the fast path names R2 keys exactly like the Next route', () => {
  assert.strictEqual(path.basename(getCacheFilePath(UPSTREAM, 'm4a')), mediaCacheFileName(UPSTREAM, 'm4a'));
  assert.match(mediaCacheFileName(UPSTREAM, 'm4a'), /^[0-9a-f]{32}\.m4a$/);
});

test('R2 hit: ranged bytes from the bucket, hardened headers, no upstream call', async () => {
  await withWorkers(audioUpstream(), async (h) => {
    const key = `media/${mediaCacheFileName(UPSTREAM, 'm4a')}`;
    h.bucket.objects.set(key, AUDIO);
    const res = await h.run(new Request(proxyUrl(`url=${encodeURIComponent(UPSTREAM)}`), { headers: { range: 'bytes=100-199' } }));
    assert.ok(res);
    assert.strictEqual(res.status, 206);
    assert.strictEqual(res.headers.get('x-proxy-cache'), 'HIT');
    assert.strictEqual(res.headers.get('content-range'), `bytes 100-199/${AUDIO.length}`);
    assert.strictEqual(res.headers.get('x-content-type-options'), 'nosniff');
    assert.strictEqual(res.headers.get('content-disposition'), 'inline');
    assert.deepStrictEqual(new Uint8Array(await res.arrayBuffer()), AUDIO.slice(100, 200));
    assert.strictEqual(h.calls.length, 0);
    assert.strictEqual(h.pending.length, 1, 'last-access touch runs in waitUntil');

    const outside = await h.run(new Request(proxyUrl(`url=${encodeURIComponent(UPSTREAM)}`), { headers: { range: 'bytes=999999-' } }));
    assert.strictEqual(outside?.status, 416);
    assert.strictEqual(outside?.headers.get('x-content-type-options'), 'nosniff');
  });
});

test('R2 miss: upstream body passed through and the file queued for the cron', async () => {
  await withWorkers(audioUpstream(), async (h) => {
    const res = await h.run(new Request(proxyUrl(`path=${encodeURIComponent('/media/test/audio/lecture-1.m4a')}`), { headers: { range: 'bytes=0-9' } }));
    assert.ok(res);
    assert.strictEqual(res.status, 206);
    assert.strictEqual(res.headers.get('x-proxy-cache'), 'MISS');
    assert.strictEqual(res.headers.get('content-range'), `bytes 0-9/${AUDIO.length}`);
    assert.strictEqual(res.headers.get('content-length'), null, 'the upstream length is not copied');
    assert.deepStrictEqual(new Uint8Array(await res.arrayBuffer()), AUDIO.slice(0, 10));
    await Promise.all(h.pending);
    const queued = h.db.prepare('SELECT key, url FROM media_fill').all() as Array<{ key: string; url: string }>;
    assert.deepStrictEqual(queued.map((r) => r.url), [UPSTREAM]);
    assert.strictEqual(queued[0].key, `media/${mediaCacheFileName(UPSTREAM, 'm4a')}`);
  });
});

test('proxy validation matches the route, and unknown actions fall back to OpenNext', async () => {
  await withWorkers(audioUpstream(), async (h) => {
    const external = await h.run(new Request(proxyUrl(`url=${encodeURIComponent('https://evil.example/a.mp3')}`)));
    assert.strictEqual(external?.status, 403);
    const page = await h.run(new Request(proxyUrl(`url=${encodeURIComponent('https://www.fayun.org/index.php')}`)));
    assert.strictEqual(page?.status, 403);
    const traversal = await h.run(new Request(proxyUrl('path=/media/../x.mp3')));
    assert.strictEqual(traversal?.status, 400);
    const preload = await h.run(new Request(proxyUrl(`action=preload&url=${encodeURIComponent(UPSTREAM)}`)));
    assert.strictEqual(preload?.status, 405);
    const probe = await h.run(new Request(proxyUrl(`action=probe&url=${encodeURIComponent(UPSTREAM)}`)));
    assert.strictEqual(await probe?.text(), 'probe-ok');
    const status = await h.run(new Request(proxyUrl(`action=status&url=${encodeURIComponent(UPSTREAM)}`)));
    assert.deepStrictEqual(await status?.json(), { isCached: false, size: 0, targetUrl: UPSTREAM });

    assert.strictEqual(await h.run(new Request(proxyUrl(`action=other&url=${encodeURIComponent(UPSTREAM)}`))), null);
    assert.strictEqual(await h.run(new Request(proxyUrl(`action=preload&url=${encodeURIComponent(UPSTREAM)}`), { method: 'POST' })), null);
    assert.strictEqual(await h.run(new Request('https://ui2.example.org/')), null);
    assert.strictEqual(await h.run(new Request('https://ui2.example.org/api/stats', { method: 'POST', body: '{}' })), null);
    assert.strictEqual(h.calls.length, 0);
  });
});

test('N2: a miss is queued only after the upstream answered with media', async () => {
  const missing = (url: string) =>
    url.includes('missing') ? new Response('nope', { status: 404 }) : new Response('<html>', { headers: { 'content-type': 'text/html' } });
  await withWorkers(missing, async (h) => {
    const notFound = await h.run(new Request(proxyUrl(`path=${encodeURIComponent('/media/missing-1.mp3')}`)));
    assert.strictEqual(notFound?.status, 404);
    const html = await h.run(new Request(proxyUrl(`path=${encodeURIComponent('/media/page.mp3')}`)));
    assert.strictEqual(html?.status, 404);
    await Promise.all(h.pending);
    assert.strictEqual((h.db.prepare('SELECT COUNT(*) AS n FROM media_fill').get() as { n: number }).n, 0);
  });
});

test('upstream active documents are refused', async () => {
  await withWorkers(() => new Response('<html>', { headers: { 'content-type': 'text/html' } }), async (h) => {
    const res = await h.run(new Request(proxyUrl(`url=${encodeURIComponent(UPSTREAM)}`)));
    assert.strictEqual(res?.status, 404);
  });
});

test('catalog: 304 on a matching ETag, then served from the edge cache', async () => {
  await withWorkers(audioUpstream(), async (h) => {
    h.db.exec(`INSERT INTO catalog_meta (key, value) VALUES ('version', 'v1'), ('header', '{"generated_at":"x"}')`);
    h.db.exec(`INSERT INTO courses (id, position, data) VALUES (1, 0, '{"id":1,"name":"a"}'), (2, 1, '{"id":2,"name":"b"}')`);
    const url = 'https://ui2.example.org/api/courses';

    const first = await h.run(new Request(url));
    assert.strictEqual(first?.status, 200);
    assert.strictEqual(first?.headers.get('etag'), catalogEtag('v1'));
    const body = await first!.text();
    assert.deepStrictEqual(JSON.parse(body), { generated_at: 'x', courses: [{ id: 1, name: 'a' }, { id: 2, name: 'b' }] });
    assert.strictEqual(h.cache.store.size, 1);

    // A cached copy wins over the rows (proves the hit path is used).
    h.db.exec('DELETE FROM courses');
    const second = await h.run(new Request(url));
    assert.strictEqual(await second!.text(), body);

    const revalidated = await h.run(new Request(url, { headers: { 'if-none-match': catalogEtag('v1') } }));
    assert.strictEqual(revalidated?.status, 304);
  });
});

test('catalog without a D1 binding falls back to OpenNext', async () => {
  const res = await workersFastPath(new Request('https://ui2.example.org/api/courses'), {}, { waitUntil: () => {} }, { edgeCache: null });
  assert.strictEqual(res, null);
});

test('list-files: one upstream lookup, then edge-cache hits; client errors negatively cached', async () => {
  const listing = JSON.stringify({ status: true, files: ['a.mp3'] });
  await withWorkers(
    (_url, init) => {
      const src = JSON.parse(String(init?.body)).src as string;
      return src === '/missing' ? new Response('nope', { status: 404 }) : new Response(listing, { headers: { 'content-type': 'application/json' } });
    },
    async (h) => {
      const post = (src: unknown) =>
        h.run(new Request('https://ui2.example.org/api/list-files', { method: 'POST', body: JSON.stringify({ src }) }));

      const miss = await post('/media/test/audio');
      assert.strictEqual(miss?.headers.get('x-cache-status'), 'MISS');
      assert.strictEqual(await miss!.text(), listing);
      const hit = await post('/media/test/audio');
      assert.strictEqual(hit?.headers.get('x-cache-status'), 'HIT');
      assert.strictEqual(await hit!.text(), listing);
      assert.strictEqual(h.calls.length, 1);

      assert.strictEqual((await post('/missing'))?.status, 404);
      const again = await post('/missing');
      assert.strictEqual(again?.status, 404);
      assert.strictEqual(again?.headers.get('x-cache-status'), 'HIT');
      assert.strictEqual(h.calls.length, 2);

      assert.strictEqual((await post('/a/../b'))?.status, 400);
      assert.strictEqual((await post(42))?.status, 400);
      assert.strictEqual((await post('x'.repeat(2000)))?.status, 400);
      assert.strictEqual((await post('x'.repeat(5000)))?.status, 413);
    }
  );
});

test('worker.ts runs the fast paths after the rate limit and before OpenNext', () => {
  const src = fs.readFileSync(path.join(ROOT, 'worker.ts'), 'utf-8');
  const limit = src.indexOf('await apiRateLimit(request)');
  const fast = src.indexOf('await workersFastPath(request, env, ctx)');
  const next = src.indexOf('openNextFetch(request, env, ctx');
  assert.ok(limit > -1 && fast > limit && next > fast);
});

test('pages: the static shell answers app URLs with the document headers (audit 2026-12-22, P2)', async () => {
  await withWorkers(audioUpstream(), async (h) => {
    const asked: string[] = [];
    h.env.ASSETS = {
      fetch: async (request) => {
        asked.push(`${request.method} ${new URL(request.url).pathname}`);
        if (request.headers.get('if-none-match') === '"v1"') return new Response(null, { status: 304, headers: { ETag: '"v1"' } });
        return new Response('<html>shell</html>', { headers: { 'Content-Type': 'text/html', ETag: '"v1"' } });
      }
    };
    const res = await h.run(new Request('https://ui2.example.org/course/97/ep/12?x=1'));
    assert.strictEqual(res?.status, 200);
    assert.strictEqual(await res!.text(), '<html>shell</html>');
    assert.match(res!.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
    assert.strictEqual(res!.headers.get('x-frame-options'), 'DENY');
    assert.strictEqual(res!.headers.get('strict-transport-security'), 'max-age=31536000');
    assert.strictEqual(res!.headers.get('cache-control'), 'public, max-age=0, must-revalidate');

    const again = await h.run(new Request('https://ui2.example.org/dir/a/b', { headers: { 'if-none-match': '"v1"' } }));
    assert.strictEqual(again?.status, 304);
    assert.deepStrictEqual(asked, ['GET /', 'GET /']);

    // Left to OpenNext: other pages, and a missing or broken asset.
    assert.strictEqual(await h.run(new Request('https://ui2.example.org/admin/access')), null);
    h.env.ASSETS = { fetch: async () => new Response('no', { status: 404 }) };
    assert.strictEqual(await h.run(new Request('https://ui2.example.org/course/97')), null);
  });
});

test('pages: the shell paths are exactly the rewrites in next.config.ts', () => {
  for (const p of ['/', '/course/97', '/course/97/ep/12', '/dir', '/dir/a', '/dir/a/b', '/dir/a/b/c']) assert.ok(isShellPath(p), p);
  for (const p of ['/course', '/course/', '/course/97/ep', '/dir/a/b/c/d', '/foo', '/admin/access', '/api/courses', '/sw.js']) {
    assert.ok(!isShellPath(p), p);
  }
  const sw = fs.readFileSync(path.join(ROOT, 'public', 'sw.js'), 'utf-8');
  const source = /const APP_PAGE = \/(.+)\/;/.exec(sw)?.[1];
  assert.ok(fs.readFileSync(path.join(ROOT, 'src/lib/workersFastPath.ts'), 'utf-8').includes(`const SHELL_PATH = /${source}/;`), 'sw.js uses the same list');
});

test('the build step finds the page and writes caching and security headers', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui2-shell-'));
  const page = path.join(dir, 'cache', 'B1', 'route-cache', 'x', '$');
  fs.mkdirSync(page, { recursive: true });
  fs.mkdirSync(path.join(dir, 'assets'));
  fs.writeFileSync(path.join(dir, 'assets', 'BUILD_ID'), 'B1');
  assert.throws(() => findShellHtml(dir), /found 0/);
  fs.writeFileSync(path.join(page, 'index.cache'), JSON.stringify({ html: '<script src="/_next/static/a.js">' }));
  assert.match(findShellHtml(dir), /a\.js/);
  const lines = headersFile().split('\n');
  assert.ok(lines.every((l) => l.length <= 2000), 'Cloudflare ignores longer lines');
  assert.match(headersFile(), /\/_next\/static\/\*\n  Cache-Control: public, max-age=31536000, immutable/);
  assert.match(headersFile(), /^\/\n  Content-Security-Policy: /);
});
