import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NextRequest } from 'next/server';

import { GET as getProxy, POST as postProxy } from '@/app/api/proxy/route';
import { isActiveDocumentType } from '@/lib/proxyPolicy';
import type { D1Database, D1PreparedStatement, R2Bucket, R2ObjectBody, R2ObjectInfo } from '@/lib/platform';
import {
  evictMedia,
  drainFillQueue,
  enqueueFill,
  fillMedia,
  reconcileMedia,
  touchMedia,
  workersMediaCache,
  type WorkersMediaCache
} from '@/lib/workersMediaCache';
import { fetchUpstream } from '@/lib/upstream';

/**
 * Cloudflare Workers migration, stage 2: the R2 media cache.
 *
 * R2 is stood in for by an in-memory bucket with the same head/get(range)/put/
 * delete semantics, D1 by node:sqlite running the real migrations, and the
 * upstream by a stubbed global fetch. The Workers build is simulated the same
 * way as in workers-runtime.test.ts.
 */

const ROOT = process.cwd();
const CONTEXT = Symbol.for('__cloudflare-context__');
const UPSTREAM = 'https://www.fayun.org/ftpadmin/media/test/audio/lecture-1.m4a';

class MemoryBucket implements R2Bucket {
  objects = new Map<string, { data: Uint8Array; contentType?: string }>();
  list?: R2Bucket['list'];

  async head(key: string): Promise<R2ObjectInfo | null> {
    const o = this.objects.get(key);
    return o ? { key, size: o.data.length, httpMetadata: { contentType: o.contentType } } : null;
  }

  async get(key: string, options?: { range?: { offset: number; length: number } }): Promise<R2ObjectBody | null> {
    const o = this.objects.get(key);
    if (!o) return null;
    const data = options?.range
      ? o.data.slice(options.range.offset, options.range.offset + options.range.length)
      : o.data;
    return { key, size: o.data.length, body: new Response(data as BodyInit).body!, httpMetadata: { contentType: o.contentType } };
  }

  async put(
    key: string,
    value: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array | string,
    options?: { httpMetadata?: { contentType?: string } }
  ): Promise<R2ObjectInfo | null> {
    const data = new Uint8Array(await new Response(value as BodyInit).arrayBuffer());
    this.objects.set(key, { data, contentType: options?.httpMetadata?.contentType });
    return { key, size: data.length };
  }

  async delete(keys: string | string[]): Promise<void> {
    for (const k of Array.isArray(keys) ? keys : [keys]) this.objects.delete(k);
  }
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

/** Deterministic "audio" bytes so ranges can be checked exactly. */
function payload(size: number): Uint8Array {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = (i * 31 + 7) % 251;
  return out;
}

const AUDIO = payload(64 * 1024);

type Upstream = (url: string, init?: RequestInit) => Response;

function audioUpstream(body = AUDIO, headers: Record<string, string> = {}): Upstream {
  return (_url, init) => {
    const range = new Headers(init?.headers).get('range');
    const base = { 'content-type': 'audio/mp4', 'accept-ranges': 'bytes', ...headers };
    const m = range ? /^bytes=(\d+)-(\d*)$/.exec(range) : null;
    if (m) {
      const start = Number(m[1]);
      const end = m[2] ? Number(m[2]) : body.length - 1;
      return new Response(body.slice(start, end + 1), {
        status: 206,
        headers: { ...base, 'content-range': `bytes ${start}-${end}/${body.length}`, 'content-length': String(end - start + 1) }
      });
    }
    return new Response(body as BodyInit, { status: 200, headers: { 'content-length': String(body.length), ...base } });
  };
}

interface Harness {
  bucket: MemoryBucket;
  db: DatabaseSync;
  upstreamCalls: string[];
  pending: Promise<unknown>[];
}

/** Runs `fn` as the Workers build with an R2 bucket, D1 and a stubbed upstream. */
async function asWorkers<T>(
  options: { upstream?: Upstream; vars?: Record<string, string>; bucket?: boolean },
  fn: (h: Harness) => Promise<T>
): Promise<T> {
  const h: Harness = { bucket: new MemoryBucket(), db: migratedDb(), upstreamCalls: [], pending: [] };
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const originalFetch = globalThis.fetch;
  Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: 'Cloudflare-Workers' },
    configurable: true,
    writable: true
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    h.upstreamCalls.push(url);
    return (options.upstream ?? audioUpstream())(url, init);
  }) as typeof fetch;
  (globalThis as Record<symbol, unknown>)[CONTEXT] = {
    env: { ...(options.bucket === false ? {} : { MEDIA: h.bucket }), DB: fakeD1(h.db), ...options.vars },
    ctx: { waitUntil: (p: Promise<unknown>) => h.pending.push(p) }
  };
  try {
    return await fn(h);
  } finally {
    delete (globalThis as Record<symbol, unknown>)[CONTEXT];
    globalThis.fetch = originalFetch;
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
    else delete (globalThis as Record<string, unknown>).navigator;
  }
}

const proxyUrl = (extra = '') => `http://localhost/api/proxy?url=${encodeURIComponent(UPSTREAM)}${extra}`;

/**
 * Lets background work finish, then runs the cron's fill drain until the
 * queue is empty, as the every-minute scheduled handler would (audit M2).
 */
async function settle(h: Harness): Promise<void> {
  while (h.pending.length) await Promise.all(h.pending.splice(0));
  for (let i = 0; i < 10; i += 1) {
    const result = await drainFillQueue(cacheFor(h), { headers: {}, rejectContentType: isActiveDocumentType });
    if (result.action === 'idle') break;
  }
}

function cacheFor(h: Harness, overrides: Partial<WorkersMediaCache> = {}): WorkersMediaCache {
  return { bucket: h.bucket, db: fakeD1(h.db), maxBytes: 1e12, maxFileBytes: 1e9, ...overrides };
}

const fillOptions = { headers: {}, rejectContentType: (ct: string) => ct.includes('text/html') };

test('a miss streams from upstream and fills R2 in the background', async () => {
  await asWorkers({}, async (h) => {
    const res = await getProxy(new NextRequest(proxyUrl(), { headers: { range: 'bytes=0-99' } }));
    assert.strictEqual(res.status, 206);
    assert.strictEqual(res.headers.get('X-Proxy-Cache'), 'MISS');
    assert.deepStrictEqual(new Uint8Array(await res.arrayBuffer()), AUDIO.slice(0, 100));

    await settle(h);
    assert.strictEqual(h.bucket.objects.size, 1, 'the whole file was stored');
    const [key, stored] = [...h.bucket.objects.entries()][0];
    assert.ok(key.startsWith('media/') && key.endsWith('.m4a'));
    assert.deepStrictEqual(stored.data, AUDIO);

    const row = h.db.prepare('SELECT size, content_type FROM media_cache').get() as { size: number; content_type: string };
    assert.strictEqual(row.size, AUDIO.length);
    assert.strictEqual(row.content_type, 'audio/mp4');
  });
});

test('a hit serves ranges, suffix ranges, full bodies and 416 from R2 without upstream', async () => {
  await asWorkers({}, async (h) => {
    await getProxy(new NextRequest(proxyUrl()));
    await settle(h);
    h.upstreamCalls.length = 0;

    const range = await getProxy(new NextRequest(proxyUrl(), { headers: { range: 'bytes=1000-1999' } }));
    assert.strictEqual(range.status, 206);
    assert.strictEqual(range.headers.get('X-Proxy-Cache'), 'HIT');
    assert.strictEqual(range.headers.get('Content-Range'), `bytes 1000-1999/${AUDIO.length}`);
    assert.strictEqual(range.headers.get('Content-Length'), '1000');
    assert.strictEqual(range.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.deepStrictEqual(new Uint8Array(await range.arrayBuffer()), AUDIO.slice(1000, 2000));

    const suffix = await getProxy(new NextRequest(proxyUrl(), { headers: { range: 'bytes=-10' } }));
    assert.strictEqual(suffix.status, 206);
    assert.deepStrictEqual(new Uint8Array(await suffix.arrayBuffer()), AUDIO.slice(-10));

    const full = await getProxy(new NextRequest(proxyUrl()));
    assert.strictEqual(full.status, 200);
    assert.strictEqual(full.headers.get('Content-Length'), String(AUDIO.length));
    assert.deepStrictEqual(new Uint8Array(await full.arrayBuffer()), AUDIO);

    const beyond = await getProxy(new NextRequest(proxyUrl(), { headers: { range: `bytes=${AUDIO.length}-` } }));
    assert.strictEqual(beyond.status, 416);
    assert.strictEqual(beyond.headers.get('Content-Range'), `bytes */${AUDIO.length}`);

    assert.deepStrictEqual(h.upstreamCalls, [], 'hits never reach upstream');

    const status = await getProxy(new NextRequest(proxyUrl('&action=status')));
    assert.deepStrictEqual(
      { ...(await status.json()), targetUrl: undefined },
      { isCached: true, size: AUDIO.length, targetUrl: undefined }
    );
  });
});

test('fills refuse what cannot be stored completely or safely', async () => {
  const cases: { upstream: Upstream; reason: string; cache?: Partial<WorkersMediaCache> }[] = [
    { upstream: () => new Response('<html>missing</html>', { status: 200, headers: { 'content-type': 'text/html', 'content-length': '20' } }), reason: 'content-type' },
    { upstream: () => new Response('nope', { status: 404 }), reason: 'status' },
    { upstream: audioUpstream(AUDIO), reason: 'too-large', cache: { maxFileBytes: 1000 } },
    { upstream: audioUpstream(AUDIO, { 'content-encoding': 'gzip' }), reason: 'encoded' },
    {
      upstream: () =>
        new Response(new ReadableStream({ start(c) { c.enqueue(AUDIO); c.close(); } }), {
          status: 200,
          headers: { 'content-type': 'audio/mp4' }
        }),
      reason: 'no-length'
    }
  ];
  for (const c of cases) {
    await asWorkers({ upstream: c.upstream }, async (h) => {
      const result = await fillMedia(cacheFor(h, c.cache), 'media/k.m4a', UPSTREAM, fillOptions);
      assert.deepStrictEqual(result, { stored: false, reason: c.reason });
      assert.strictEqual(h.bucket.objects.size, 0);
      assert.strictEqual((h.db.prepare('SELECT COUNT(*) AS n FROM media_cache').get() as { n: number }).n, 0);
    });
  }
});

test('a short write is discarded instead of being indexed', async () => {
  await asWorkers({ upstream: audioUpstream(AUDIO, { 'content-length': String(AUDIO.length + 5) }) }, async (h) => {
    const result = await fillMedia(cacheFor(h), 'media/k.m4a', UPSTREAM, fillOptions);
    assert.deepStrictEqual(result, { stored: false, reason: 'short-write' });
    assert.strictEqual(h.bucket.objects.size, 0);
  });
});

test('eviction removes least recently used entries until the budget fits', async () => {
  await asWorkers({}, async (h) => {
    const cache = cacheFor(h, { maxBytes: 250 });
    const insert = h.db.prepare(
      'INSERT INTO media_cache (key, url, size, content_type, created_at, last_access) VALUES (?, ?, 100, NULL, 0, ?)'
    );
    for (const [key, access] of [['old', 10], ['mid', 20], ['new', 30]] as const) {
      insert.run(key, key, access);
      h.bucket.objects.set(key, { data: new Uint8Array(100) });
    }
    assert.strictEqual(await evictMedia(cache), 1);
    assert.deepStrictEqual([...h.bucket.objects.keys()].sort(), ['mid', 'new']);
    const keys = (h.db.prepare('SELECT key FROM media_cache ORDER BY key').all() as { key: string }[]).map((r) => r.key);
    assert.deepStrictEqual(keys, ['mid', 'new']);
    assert.strictEqual(await evictMedia(cache), 0, 'nothing more to do once under budget');
  });
});

test('touch refreshes last_access at most once an hour', async () => {
  await asWorkers({}, async (h) => {
    h.db.prepare(
      "INSERT INTO media_cache (key, url, size, content_type, created_at, last_access) VALUES ('k', 'u', 1, NULL, 0, 1000)"
    ).run();
    const cache = cacheFor(h);
    const access = () => (h.db.prepare("SELECT last_access FROM media_cache WHERE key = 'k'").get() as { last_access: number }).last_access;
    await touchMedia(cache, 'k', 2000);
    assert.strictEqual(access(), 1000, 'within the hour: no write');
    await touchMedia(cache, 'k', 1000 + 3601);
    assert.strictEqual(access(), 4601);
  });
});

test('MEDIA_CACHE=off or a missing bucket falls back to pass-through', async () => {
  await asWorkers({ vars: { MEDIA_CACHE: 'off' } }, async (h) => {
    assert.strictEqual(workersMediaCache(), null);
    const res = await getProxy(new NextRequest(proxyUrl()));
    assert.strictEqual(res.headers.get('X-Proxy-Cache'), 'MISS');
    await settle(h);
    assert.strictEqual(h.bucket.objects.size, 0);
    const preload = await postProxy(new NextRequest(proxyUrl('&action=preload'), { method: 'POST' }));
    assert.strictEqual(preload.status, 202);
  });
  await asWorkers({ bucket: false }, async () => {
    assert.strictEqual(workersMediaCache(), null);
  });
});

test('vars set the cache budgets', async () => {
  await asWorkers({ vars: { MEDIA_CACHE_MAX_BYTES: '1234', MEDIA_CACHE_MAX_FILE_BYTES: '56' } }, async () => {
    const cache = workersMediaCache();
    assert.strictEqual(cache?.maxBytes, 1234);
    assert.strictEqual(cache?.maxFileBytes, 56);
  });
  await asWorkers({ vars: { MEDIA_CACHE_MAX_BYTES: 'junk' } }, async () => {
    assert.strictEqual(workersMediaCache()?.maxBytes, 2 * 1024 ** 3);
  });
});

test('same-origin preload fills R2 once', async () => {
  await asWorkers({}, async (h) => {
    const preload = () =>
      postProxy(
        new NextRequest(proxyUrl('&action=preload'), {
          method: 'POST',
          headers: { 'sec-fetch-site': 'same-origin', origin: 'http://localhost', host: 'localhost' }
        })
      );
    const first = await preload();
    assert.strictEqual(first.status, 200);
    await settle(h);
    assert.strictEqual(h.bucket.objects.size, 1);
    const calls = h.upstreamCalls.length;
    await preload();
    await settle(h);
    assert.strictEqual(h.upstreamCalls.length, calls, 'an already cached file is not downloaded again');
  });
});

test('fetchUpstream skips the idle guard on Workers', async () => {
  await asWorkers({}, async () => {
    const res = await fetchUpstream(UPSTREAM);
    // The guard re-wraps the body in a new Response; without it the upstream
    // response (and its native, length-known body) is returned as is.
    assert.strictEqual(res.headers.get('content-length'), String(AUDIO.length));
    assert.deepStrictEqual(new Uint8Array(await res.arrayBuffer()), AUDIO);
  });
});

test('M2: a miss is queued once and the cron fills it; a file that cannot be stored is not retried', async () => {
  await asWorkers({}, async (h) => {
    await getProxy(new NextRequest(proxyUrl(), { headers: { range: 'bytes=0-99' } }));
    await getProxy(new NextRequest(proxyUrl(), { headers: { range: 'bytes=100-199' } }));
    while (h.pending.length) await Promise.all(h.pending.splice(0));
    assert.strictEqual((h.db.prepare('SELECT COUNT(*) AS n FROM media_fill').get() as { n: number }).n, 1);
    assert.strictEqual(h.bucket.objects.size, 0, 'nothing is downloaded inside the request');

    const cache = cacheFor(h, { maxFileBytes: 10 });
    const opts = { headers: {}, rejectContentType: isActiveDocumentType };
    const first = await drainFillQueue(cache, opts);
    assert.strictEqual(first.action === 'skipped' && first.reason, 'too-large');
    assert.deepStrictEqual(await drainFillQueue(cache, opts), { action: 'idle' }, 'a permanent skip is not retried');
  });
});

test('N2: the fill queue stops growing at its cap; files given up on do not count', async () => {
  await asWorkers({}, async (h) => {
    const cache = cacheFor(h);
    await enqueueFill(cache, 'media/a.m4a', UPSTREAM, 1000, 2);
    await enqueueFill(cache, 'media/b.m4a', UPSTREAM, 1000, 2);
    await enqueueFill(cache, 'media/c.m4a', UPSTREAM, 1000, 2);
    const keys = () => (h.db.prepare('SELECT key FROM media_fill ORDER BY key').all() as { key: string }[]).map((r) => r.key);
    assert.deepStrictEqual(keys(), ['media/a.m4a', 'media/b.m4a'], 'full queue: the miss is dropped');
    h.db.prepare("UPDATE media_fill SET failures = 3 WHERE key = 'media/a.m4a'").run();
    await enqueueFill(cache, 'media/c.m4a', UPSTREAM, 1000, 2);
    assert.deepStrictEqual(keys(), ['media/a.m4a', 'media/b.m4a', 'media/c.m4a']);
    await enqueueFill(cache, 'media/b.m4a', UPSTREAM, 2000, 5);
    assert.strictEqual(keys().length, 3, 'a queued file is not added twice');
  });
});

test('M2: a claim cut off by the platform counts as a failure and is retaken later', async () => {
  await asWorkers({}, async (h) => {
    const cache = cacheFor(h);
    await enqueueFill(cache, 'media/x.m4a', UPSTREAM, 1000);
    h.db.prepare('UPDATE media_fill SET started_at = 1000').run();
    const opts = { headers: {}, rejectContentType: isActiveDocumentType };
    assert.deepStrictEqual(await drainFillQueue(cache, { ...opts, now: 1000 + 60 }), { action: 'idle' }, 'still claimed');
    const retried = await drainFillQueue(cache, { ...opts, now: 1000 + 16 * 60 });
    assert.strictEqual(retried.action, 'filled');
  });
});

test('M3: a failed index write removes the object, and reconcile deletes unindexed objects', async () => {
  await asWorkers({}, async (h) => {
    const broken = cacheFor(h, {
      db: {
        prepare: () => ({
          bind() {
            return this;
          },
          first: async () => null,
          all: async () => ({ results: [] }),
          run: async () => {
            throw new Error('D1 quota exceeded');
          }
        }),
        batch: async () => []
      } as never
    });
    await assert.rejects(fillMedia(broken, 'media/k.m4a', UPSTREAM, fillOptions), /quota/);
    assert.strictEqual(h.bucket.objects.size, 0);

    h.bucket.objects.set('media/orphan.m4a', { data: new Uint8Array(3) });
    h.bucket.list = async () => ({
      objects: [...h.bucket.objects.keys()].map((key) => ({ key, size: 3, uploaded: new Date(0) })),
      truncated: false
    });
    const result = await reconcileMedia(cacheFor(h));
    assert.strictEqual(result.orphansDeleted, 1);
    assert.strictEqual(h.bucket.objects.size, 0);
  });
});
