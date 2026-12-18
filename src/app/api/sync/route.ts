import { NextResponse } from 'next/server';

import { isCrossSiteRequest, readJsonBodyLimited } from '@/lib/adminAuth';
import { workersDb, workersEnv, type D1Database } from '@/lib/platform';
import {
  MAX_SYNC_BYTES,
  SYNC_MAX_NEW_PER_DAY,
  SYNC_MAX_NEW_PER_IP,
  SYNC_MAX_VAULTS,
  SYNC_SEEN_INTERVAL_MS,
  isValidSyncCode,
  syncCodeId,
  utf8Length
} from '@/lib/syncCode';
import { taipeiDay } from '@/lib/usageEvents';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store, max-age=0' } as const;
/** Writes to one vault closer together than this are refused (429). */
const MIN_WRITE_INTERVAL_MS = 3000;

function reply(status: number, body: Record<string, unknown>): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number.parseInt((raw ?? '').trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

interface VaultRow {
  data: string;
  version: number;
  updated_at: number;
  last_seen: number;
}

/** Only `fayun_*` keys with string values, as the backup format. */
function validData(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.entries(value as Record<string, unknown>).every(
    ([k, v]) => k.startsWith('fayun_') && k.length < 80 && typeof v === 'string'
  );
}

/** Records that a device used the vault, at most once a day (no write on most pulls). */
async function markSeen(db: D1Database, id: string, row: VaultRow, now: number): Promise<void> {
  if (now - row.last_seen < SYNC_SEEN_INTERVAL_MS) return;
  await db.prepare('UPDATE sync_vault SET last_seen = ?1 WHERE id = ?2').bind(now, id).run();
}

/**
 * Whether a new vault may be created now (audit S1).
 *
 * Anyone can invent a sync code, so creation is the one sync operation an
 * anonymous caller could repeat to fill the Free plan's 500 MB database. Two
 * global bounds keep the worst case to sync alone: a total vault count and a
 * daily creation count. Both cost one small read; a creation adds one write.
 */
async function creationAllowed(db: D1Database, now: number): Promise<'ok' | 'full' | 'daily'> {
  const env = workersEnv();
  const maxVaults = positiveInt(env?.SYNC_MAX_VAULTS, SYNC_MAX_VAULTS);
  const maxPerDay = positiveInt(env?.SYNC_MAX_NEW_PER_DAY, SYNC_MAX_NEW_PER_DAY);
  const today = await db
    .prepare('SELECT created FROM sync_daily WHERE day = ?1')
    .bind(taipeiDay(now))
    .first<{ created: number }>();
  if ((today?.created ?? 0) >= maxPerDay) return 'daily';
  // COUNT reads one index entry per vault; bounded by maxVaults itself.
  const total = await db.prepare('SELECT COUNT(*) AS n FROM sync_vault').first<{ n: number }>();
  if ((total?.n ?? 0) >= maxVaults) return 'full';
  return 'ok';
}

interface EdgeCache {
  match(request: Request | string): Promise<Response | undefined>;
  put(request: Request | string, response: Response): Promise<void>;
}

const IP_COUNT_ORIGIN = 'https://sync-new.internal';

/**
 * Per-IP daily count of created vaults (audit 2026-12-18, N1), kept in the
 * data centre's Cache API: free, no D1 rows. Not atomic and per data centre,
 * so a determined caller gets a little past it; the global limits above stay
 * the hard bound. Requests without CF-Connecting-IP (local dev, tests) or
 * without a cache are not counted.
 */
function ipCounter(request: Request, now: number): { cache: EdgeCache; key: string } | null {
  const ip = (request.headers.get('cf-connecting-ip') || '').trim();
  const cache = (globalThis as { caches?: { default?: EdgeCache } }).caches?.default;
  if (!ip || !cache) return null;
  return { cache, key: `${IP_COUNT_ORIGIN}/${taipeiDay(now)}/${encodeURIComponent(ip)}` };
}

async function ipCreations(counter: { cache: EdgeCache; key: string } | null): Promise<number> {
  if (!counter) return 0;
  try {
    const hit = await counter.cache.match(counter.key);
    return hit ? Number(await hit.text()) || 0 : 0;
  } catch {
    return 0;
  }
}

async function recordIpCreation(counter: { cache: EdgeCache; key: string } | null, previous: number): Promise<void> {
  if (!counter) return;
  try {
    await counter.cache.put(
      counter.key,
      new Response(String(previous + 1), { headers: { 'Cache-Control': 'max-age=172800', 'Content-Type': 'text/plain' } })
    );
  } catch {
    // Best effort: never fail a sync because of the counter.
  }
}

/**
 * Cross-device sync of learning records (learning audit item 7).
 *
 * POST { op: 'pull' | 'push' | 'delete', code, data?, version? }.
 * The code is a secret the reader holds; the row is keyed by its SHA-256.
 * Merging happens in the browser with the same rules as a backup restore;
 * this route only stores the result, with compare-and-swap on `version`.
 */
export async function POST(request: Request): Promise<NextResponse> {
  if (isCrossSiteRequest(request)) return reply(403, { error: 'cross-site' });
  const db = workersDb();
  if (!db) return reply(503, { error: '同步只在正式網站提供。', code: 'SYNC_UNAVAILABLE' });

  // Streamed with a hard cap: an oversized body is refused before it is
  // buffered whole (the old `request.text()` read up to 100 MB first).
  const parsed = await readJsonBodyLimited(request, MAX_SYNC_BYTES * 2 + 1024);
  if (!parsed.ok) {
    return parsed.status === 413
      ? reply(413, { error: '學習紀錄太大，無法同步。', code: 'SYNC_TOO_LARGE' })
      : reply(400, { error: 'bad json' });
  }
  const body = (parsed.value && typeof parsed.value === 'object' ? parsed.value : {}) as {
    op?: unknown;
    code?: unknown;
    data?: unknown;
    version?: unknown;
  };
  const code = typeof body.code === 'string' ? body.code : '';
  if (!isValidSyncCode(code)) return reply(400, { error: '同步碼格式不正確。', code: 'SYNC_BAD_CODE' });

  try {
    return await handle(db, body, await syncCodeId(code), request);
  } catch (error) {
    // A D1 failure (daily quota, size limit) used to surface as a bare 500.
    console.error('[sync] D1 error:', error);
    return reply(503, { error: '同步服務暫時無法使用，稍後會再試。', code: 'SYNC_STORE_ERROR' });
  }
}

async function handle(
  db: D1Database,
  body: { op?: unknown; data?: unknown; version?: unknown },
  id: string,
  request: Request
): Promise<NextResponse> {
  const now = Date.now();
  const row = await db
    .prepare('SELECT data, version, updated_at, last_seen FROM sync_vault WHERE id = ?')
    .bind(id)
    .first<VaultRow>();

  if (body.op === 'pull') {
    if (!row) return reply(200, { exists: false });
    await markSeen(db, id, row, now);
    return reply(200, { exists: true, data: JSON.parse(row.data), version: row.version, updatedAt: row.updated_at });
  }

  if (body.op === 'delete') {
    await db.prepare('DELETE FROM sync_vault WHERE id = ?').bind(id).run();
    return reply(200, { deleted: true });
  }

  if (body.op !== 'push') return reply(400, { error: 'unknown op' });
  if (!validData(body.data)) return reply(400, { error: '同步資料格式不正確。' });
  const json = JSON.stringify(body.data);
  if (utf8Length(json) > MAX_SYNC_BYTES) {
    return reply(413, { error: '學習紀錄太大，無法同步。', code: 'SYNC_TOO_LARGE' });
  }

  if (!row) {
    const counter = ipCounter(request, now);
    const fromThisIp = await ipCreations(counter);
    if (fromThisIp >= positiveInt(workersEnv()?.SYNC_MAX_NEW_PER_IP, SYNC_MAX_NEW_PER_IP)) {
      return reply(429, {
        error: '這個網路今天新開的同步碼已達上限，請明天再試，或輸入已有的同步碼。',
        code: 'SYNC_IP_DAILY_LIMIT'
      });
    }
    const allowed = await creationAllowed(db, now);
    if (allowed !== 'ok') {
      return reply(503, {
        error: allowed === 'daily' ? '今天新開的同步已達上限，請明天再試。' : '同步空間已滿，請稍後再試。',
        code: allowed === 'daily' ? 'SYNC_DAILY_LIMIT' : 'SYNC_FULL'
      });
    }
    // A new vault. If another device created it a moment ago, the insert is
    // ignored and the caller is told to pull first.
    const inserted = (await db
      .prepare(
        'INSERT INTO sync_vault (id, data, version, created_at, updated_at, last_seen) VALUES (?, ?, 1, ?, ?, ?) ON CONFLICT(id) DO NOTHING'
      )
      .bind(id, json, now, now, now)
      .run()) as { meta?: { changes?: number } } | undefined;
    if (!inserted?.meta || inserted.meta.changes !== 0) {
      await recordIpCreation(counter, fromThisIp);
      await db
        .prepare('INSERT INTO sync_daily (day, created) VALUES (?1, 1) ON CONFLICT(day) DO UPDATE SET created = created + 1')
        .bind(taipeiDay(now))
        .run();
    }
    const created = await db.prepare('SELECT version, data FROM sync_vault WHERE id = ?').bind(id).first<{ version: number; data: string }>();
    if (created && created.data === json) return reply(200, { version: created.version });
    return reply(409, { error: 'conflict', code: 'SYNC_CONFLICT' });
  }

  const expected = Number(body.version);
  if (!Number.isInteger(expected) || expected !== row.version) {
    return reply(409, { error: 'conflict', code: 'SYNC_CONFLICT' });
  }
  if (now - row.updated_at < MIN_WRITE_INTERVAL_MS) {
    return reply(429, { error: '同步太頻繁，請稍後再試。', code: 'SYNC_TOO_SOON' });
  }
  const result = (await db
    .prepare('UPDATE sync_vault SET data = ?, version = version + 1, updated_at = ?, last_seen = ? WHERE id = ? AND version = ?')
    .bind(json, now, now, id, expected)
    .run()) as { meta?: { changes?: number } } | undefined;
  if (result?.meta && result.meta.changes === 0) return reply(409, { error: 'conflict', code: 'SYNC_CONFLICT' });
  return reply(200, { version: expected + 1 });
}
