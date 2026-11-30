import { NextResponse } from 'next/server';

import { isCrossSiteRequest } from '@/lib/adminAuth';
import { workersDb } from '@/lib/platform';
import { MAX_SYNC_BYTES, isValidSyncCode, syncCodeId } from '@/lib/syncCode';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store, max-age=0' } as const;
/** Writes to one vault closer together than this are refused (429). */
const MIN_WRITE_INTERVAL_MS = 3000;

function reply(status: number, body: Record<string, unknown>): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

interface VaultRow {
  data: string;
  version: number;
  updated_at: number;
}

/** Only `fayun_*` keys with string values, as the backup format. */
function validData(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.entries(value as Record<string, unknown>).every(
    ([k, v]) => k.startsWith('fayun_') && k.length < 80 && typeof v === 'string'
  );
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

  const text = await request.text();
  if (text.length > MAX_SYNC_BYTES + 1024) return reply(413, { error: '學習紀錄太大，無法同步。' });
  let body: { op?: unknown; code?: unknown; data?: unknown; version?: unknown };
  try {
    body = JSON.parse(text);
  } catch {
    return reply(400, { error: 'bad json' });
  }
  const code = typeof body.code === 'string' ? body.code : '';
  if (!isValidSyncCode(code)) return reply(400, { error: '同步碼格式不正確。', code: 'SYNC_BAD_CODE' });
  const id = await syncCodeId(code);

  const row = await db
    .prepare('SELECT data, version, updated_at FROM sync_vault WHERE id = ?')
    .bind(id)
    .first<VaultRow>();

  if (body.op === 'pull') {
    if (!row) return reply(200, { exists: false });
    return reply(200, { exists: true, data: JSON.parse(row.data), version: row.version, updatedAt: row.updated_at });
  }

  if (body.op === 'delete') {
    await db.prepare('DELETE FROM sync_vault WHERE id = ?').bind(id).run();
    return reply(200, { deleted: true });
  }

  if (body.op !== 'push') return reply(400, { error: 'unknown op' });
  if (!validData(body.data)) return reply(400, { error: '同步資料格式不正確。' });
  const json = JSON.stringify(body.data);
  if (json.length > MAX_SYNC_BYTES) return reply(413, { error: '學習紀錄太大，無法同步。' });
  const now = Date.now();

  if (!row) {
    // A new vault. If another device created it a moment ago, the insert is
    // ignored and the caller is told to pull first.
    await db
      .prepare('INSERT INTO sync_vault (id, data, version, created_at, updated_at) VALUES (?, ?, 1, ?, ?) ON CONFLICT(id) DO NOTHING')
      .bind(id, json, now, now)
      .run();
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
    .prepare('UPDATE sync_vault SET data = ?, version = version + 1, updated_at = ? WHERE id = ? AND version = ?')
    .bind(json, now, id, expected)
    .run()) as { meta?: { changes?: number } } | undefined;
  if (result?.meta && result.meta.changes === 0) return reply(409, { error: 'conflict', code: 'SYNC_CONFLICT' });
  return reply(200, { version: expected + 1 });
}
