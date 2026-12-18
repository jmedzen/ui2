/**
 * Browser side of the cross-device sync (learning audit item 7).
 *
 * Each sync is pull → merge into this device (backup rules: union, newer
 * record wins) → push the merged set if it differs from what the server
 * holds. The server keeps one version number per code, so when two devices
 * push at once the later one is refused, pulls again and retries.
 *
 * The code itself is kept outside the `fayun_` prefix: it is a secret for
 * this device, not learning data, and must never end up in a backup file.
 */
import { mergeLearningData, syncedKeys } from './learningBackup';
import { isValidSyncCode, normalizeSyncCode } from './syncCode';
import { trackEvent } from './usageStats';

const CODE_KEY = 'ui2_sync_code';
const STATE_KEY = 'ui2_sync_state';

export interface SyncState {
  version: number;
  /** Epoch ms of the last successful sync. */
  lastSync: number;
  /** Hash of the data the server held after the last sync. */
  hash: string;
}

export type SyncResult =
  | { ok: true; changedLocal: number; pushed: boolean }
  | { ok: false; error: string; code?: string };

function storage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function getSyncCode(): string | null {
  const value = storage()?.getItem(CODE_KEY) ?? null;
  return value && isValidSyncCode(value) ? value : null;
}

let stateRaw: string | null | undefined;
let stateValue: SyncState | null = null;

/** Memoised on the stored string, so it is safe for useSyncExternalStore. */
export function readSyncState(): SyncState | null {
  let raw: string | null = null;
  try {
    raw = storage()?.getItem(STATE_KEY) ?? null;
  } catch {
    raw = null;
  }
  if (raw === stateRaw) return stateValue;
  stateRaw = raw;
  try {
    const v = raw ? (JSON.parse(raw) as SyncState) : null;
    stateValue = v && Number.isFinite(v.version) && Number.isFinite(v.lastSync) ? v : null;
  } catch {
    stateValue = null;
  }
  return stateValue;
}

function writeSyncState(state: SyncState | null): void {
  const s = storage();
  if (!s) return;
  try {
    if (state) s.setItem(STATE_KEY, JSON.stringify(state));
    else s.removeItem(STATE_KEY);
  } catch {}
  syncListeners.forEach((l) => l());
}

/** The learning keys this device holds, for the sync payload. */
export function localSyncData(): Record<string, string> {
  const s = storage();
  const out: Record<string, string> = {};
  if (!s) return out;
  for (const key of syncedKeys()) {
    try {
      const value = s.getItem(key);
      if (value !== null) out[key] = value;
    } catch {}
  }
  return out;
}

/** Small stable hash (FNV-1a over sorted keys) to tell "changed" from "same". */
export function hashData(data: Record<string, string>): string {
  let h = 0x811c9dc5;
  for (const key of Object.keys(data).sort()) {
    const text = `${key}\u0000${data[key]}\u0001`;
    for (let i = 0; i < text.length; i += 1) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
  }
  return h.toString(16);
}

async function call(body: Record<string, unknown>): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await fetch('/api/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store'
  });
  let data: Record<string, unknown> = {};
  try {
    data = (await res.json()) as Record<string, unknown>;
  } catch {}
  return { status: res.status, data };
}

let running: Promise<SyncResult> | null = null;

/** One full sync round; concurrent calls share the running one. */
export function syncNow(): Promise<SyncResult> {
  if (running) return running;
  running = doSync().finally(() => {
    running = null;
  });
  return running;
}

async function doSync(attempt = 0): Promise<SyncResult> {
  const code = getSyncCode();
  if (!code) return { ok: false, error: '尚未設定同步碼。' };
  try {
    const pulled = await call({ op: 'pull', code });
    if (pulled.status !== 200) {
      return { ok: false, error: String(pulled.data.error || `同步失敗（${pulled.status}）`), code: String(pulled.data.code || '') };
    }
    let changedLocal = 0;
    let remoteHash = '';
    let version: number | undefined;
    if (pulled.data.exists) {
      const remote = (pulled.data.data || {}) as Record<string, string>;
      remoteHash = hashData(remote);
      version = Number(pulled.data.version);
      changedLocal = mergeLearningData(remote);
    }
    const local = localSyncData();
    const localHash = hashData(local);
    if (pulled.data.exists && localHash === remoteHash) {
      writeSyncState({ version: version as number, lastSync: Date.now(), hash: localHash });
      return { ok: true, changedLocal, pushed: false };
    }
    const pushed = await call({ op: 'push', code, data: local, version });
    if (pushed.status === 409 && attempt < 2) return doSync(attempt + 1);
    if (pushed.status === 429 && pushed.data.code !== 'SYNC_IP_DAILY_LIMIT') {
      // Another device just wrote; the next round picks it up.
      return { ok: true, changedLocal, pushed: false };
    }
    if (pushed.status !== 200) {
      return { ok: false, error: String(pushed.data.error || `同步失敗（${pushed.status}）`), code: String(pushed.data.code || '') };
    }
    writeSyncState({ version: Number(pushed.data.version), lastSync: Date.now(), hash: localHash });
    return { ok: true, changedLocal, pushed: true };
  } catch {
    return { ok: false, error: '無法連線，稍後會再試。', code: 'SYNC_OFFLINE' };
  }
}

/** Turns sync on with a code (new or typed from another device) and syncs. */
export async function enableSync(rawCode: string): Promise<SyncResult> {
  const code = normalizeSyncCode(rawCode);
  if (!isValidSyncCode(code)) return { ok: false, error: '同步碼應為 16 個字元，例如 ABCD-EFGH-JKMN-PQRS。' };
  try {
    storage()?.setItem(CODE_KEY, code);
  } catch {
    return { ok: false, error: '瀏覽器不允許儲存資料。' };
  }
  writeSyncState(null);
  trackEvent('sync_enable');
  return syncNow();
}

/** Stops syncing on this device (the records stay here and on the server). */
export function disableSync(): void {
  try {
    storage()?.removeItem(CODE_KEY);
  } catch {}
  writeSyncState(null);
}

/** Deletes the server copy, then stops syncing here. */
export async function deleteRemoteAndDisable(): Promise<boolean> {
  const code = getSyncCode();
  if (code) {
    try {
      const res = await call({ op: 'delete', code });
      if (res.status !== 200) return false;
    } catch {
      return false;
    }
  }
  disableSync();
  return true;
}

/** True when local learning data changed since the last sync. */
export function hasLocalChanges(): boolean {
  const state = readSyncState();
  if (!state) return true;
  return hashData(localSyncData()) !== state.hash;
}

const syncListeners = new Set<() => void>();
export function subscribeSyncState(listener: () => void): () => void {
  syncListeners.add(listener);
  return () => {
    syncListeners.delete(listener);
  };
}

/**
 * How often a changed device pushes while open. 5 minutes (was 3) keeps a
 * full hour of listening at about 24 sync calls, under the server's 40 an
 * hour per IP (src/lib/apiRateLimit.ts).
 */
export const AUTO_SYNC_INTERVAL_MS = 5 * 60 * 1000;
/** Returning to the tab syncs at most this often, so tab-hopping cannot use up the hourly limit. */
export const VISIBLE_SYNC_MIN_GAP_MS = 2 * 60 * 1000;
