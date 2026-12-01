/**
 * Backup, restore and merge of everything a learner has built up locally.
 *
 * All learning data (resume points, finished episodes, favourites, notes, …)
 * lives in `localStorage`, which Safari clears for sites not visited for a
 * week and which never leaves the device. This module is the one place that
 * knows which keys are learning data and how two copies of each are merged,
 * so the file backup in the settings dialog and the cross-device sync use the
 * same rules:
 *
 *  - Merging never loses a record that only one side has.
 *  - When both sides hold the same record, the newer one (by its own
 *    timestamp) wins, so restoring an old backup cannot roll progress back.
 *  - Values are validated with the same readers the app uses, so a damaged or
 *    hand-edited file cannot put something into storage the app would choke on.
 */
import {
  COMPLETED_KEY,
  FAVORITES_KEY,
  PROGRESS_KEY,
  browserStorage,
  pruneProgressMap,
  readCompletedMap,
  readFavorites,
  readProgressMap,
  notifyStoredLearningData,
  MAX_FAVORITES,
  type CompletedMap,
  type FavoriteRecord,
  type ProgressMap,
  type SafeStorage
} from './playbackStore';
import { RECENT_COURSES_STORAGE_KEY, notifyRecentCourses, parseRecentCourseIds } from './recentCourses';
import { notifyNotes } from './studyNotes';
import { LEARNING_PATH_KEY, notifyChosenPath, parseChosenPath } from './learningPaths';
import { notifyListening } from './listeningStats';

export const BACKUP_APP_ID = 'fayun-ui2-learning';
export const BACKUP_FORMAT_VERSION = 1;

/** Keys that are device settings or admin state, never learning data. */
const EXCLUDED_KEYS = new Set<string>(['fayun_task_token', 'fayun_settings_modal_width']);

/** Prefix shared by every key this app writes. */
const KEY_PREFIX = 'fayun_';

export interface LearningBackup {
  app: typeof BACKUP_APP_ID;
  version: number;
  exportedAt: string;
  /** Raw storage values by key (strings, exactly as stored). */
  data: Record<string, string>;
}

type Merger = (local: string | null, incoming: string) => string | null;

/** A one-key storage view, so the app's own readers can validate a raw value. */
function single(key: string, raw: string | null): SafeStorage {
  return {
    getItem: (k: string) => (k === key ? raw : null),
    setItem: () => {}
  };
}

function mergeProgress(local: string | null, incoming: string): string | null {
  const a = readProgressMap(single(PROGRESS_KEY, local));
  const b = readProgressMap(single(PROGRESS_KEY, incoming));
  const out: ProgressMap = { ...a };
  for (const [cid, episodes] of Object.entries(b)) {
    const merged = { ...(out[cid] || {}) };
    for (const [name, value] of Object.entries(episodes)) {
      const mine = merged[name];
      if (!mine || value.at > mine.at) merged[name] = value;
    }
    out[cid] = merged;
  }
  return JSON.stringify(pruneProgressMap(out));
}

function mergeCompleted(local: string | null, incoming: string): string | null {
  const a = readCompletedMap(single(COMPLETED_KEY, local));
  const b = readCompletedMap(single(COMPLETED_KEY, incoming));
  const out: CompletedMap = { ...a };
  for (const [cid, episodes] of Object.entries(b)) {
    const merged = { ...(out[cid] || {}) };
    for (const [name, at] of Object.entries(episodes)) {
      // The newer finish wins: `isEpisodeFinished` compares it with the
      // newest resume point to tell "heard" from "started again".
      merged[name] = merged[name] ? Math.max(merged[name], at) : at;
    }
    out[cid] = merged;
  }
  return JSON.stringify(out);
}

function mergeFavorites(local: string | null, incoming: string): string | null {
  const a = readFavorites(single(FAVORITES_KEY, local));
  const b = readFavorites(single(FAVORITES_KEY, incoming));
  const byId = new Map<number, FavoriteRecord>();
  for (const fav of [...a, ...b]) {
    const prev = byId.get(fav.id);
    if (!prev || fav.at > prev.at) byId.set(fav.id, fav);
  }
  const list = [...byId.values()].sort((x, y) => y.at - x.at).slice(0, MAX_FAVORITES);
  return JSON.stringify(list);
}

function mergeRecent(local: string | null, incoming: string): string | null {
  const a = parseRecentCourseIds(local);
  const b = parseRecentCourseIds(incoming);
  const seen = new Set<number>();
  const out: number[] = [];
  for (const id of [...a, ...b]) {
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return JSON.stringify(out);
}

/**
 * Maps of `{ [key]: { at, ... } }` where the newer `at` wins (video positions,
 * notes, pages). Entries without a finite `at` are dropped.
 */
export function mergeTimestampedMap(local: string | null, incoming: string, max = 2000): string | null {
  const parse = (raw: string | null): Record<string, { at: number }> => {
    if (!raw) return {};
    try {
      const value = JSON.parse(raw) as unknown;
      if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
      const out: Record<string, { at: number }> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (v && typeof v === 'object' && Number.isFinite((v as { at?: unknown }).at)) {
          out[k] = v as { at: number };
        }
      }
      return out;
    } catch {
      return {};
    }
  };
  const a = parse(local);
  const b = parse(incoming);
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) {
    if (!out[k] || v.at > out[k].at) out[k] = v;
  }
  const kept = Object.entries(out)
    .sort((x, y) => y[1].at - x[1].at)
    .slice(0, max);
  return JSON.stringify(Object.fromEntries(kept));
}

/** Numeric maps where the larger value wins (play counts, minutes per day). */
export function mergeMaxNumberMap(local: string | null, incoming: string): string | null {
  const parse = (raw: string | null): Record<string, number> => {
    if (!raw) return {};
    try {
      const value = JSON.parse(raw) as unknown;
      if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
      const out: Record<string, number> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[k] = v;
      }
      return out;
    } catch {
      return {};
    }
  };
  const a = parse(local);
  const b = parse(incoming);
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = Math.max(out[k] || 0, v);
  return JSON.stringify(out);
}

function mergeNewerChoice(local: string | null, incoming: string): string | null {
  const a = parseChosenPath(local);
  const b = parseChosenPath(incoming);
  if (!b) return local;
  if (!a || b.at > a.at) return incoming;
  return local;
}

/**
 * Keys with their own merge rule. Other `fayun_` keys (preferences, the last
 * tab per course, …) are copied only when this device has no value yet, so a
 * restore never overrides settings chosen here.
 */
const MERGERS = new Map<string, Merger>([
  [PROGRESS_KEY, mergeProgress],
  [COMPLETED_KEY, mergeCompleted],
  [FAVORITES_KEY, mergeFavorites],
  [RECENT_COURSES_STORAGE_KEY, mergeRecent],
  ['fayun_video_progress_v1', (l, i) => mergeTimestampedMap(l, i, 100)],
  // Notes keep tombstones (`deleted`), so a newer delete wins over an edit.
  ['fayun_notes_v1', (l, i) => mergeTimestampedMap(l, i, 5000)],
  ['fayun_course_meta_v1', (l, i) => mergeTimestampedMap(l, i, 400)],
  ['fayun_pdf_pages_v1', (l, i) => mergeTimestampedMap(l, i, 500)],
  // Counters: the larger value is the one that has seen more listening.
  ['fayun_play_counts_v1', mergeMaxNumberMap],
  ['fayun_listen_log_v1', mergeMaxNumberMap],
  // The chosen learning path: the newer choice (or newer "stopped") wins.
  [LEARNING_PATH_KEY, mergeNewerChoice]
]);

/** Lets other modules (notes, stats, …) register their merge rule. */
export function registerLearningMerger(key: string, merger: Merger): void {
  MERGERS.set(key, merger);
}

/** Keys that carry learning records (and so take part in the sync). */
export function syncedKeys(): string[] {
  return [...MERGERS.keys()];
}

function isLearningKey(key: string): boolean {
  return key.startsWith(KEY_PREFIX) && !EXCLUDED_KEYS.has(key);
}

/** Every learning key currently stored on this device. */
export function collectLearningData(storage: Storage | null = rawStorage()): Record<string, string> {
  const out: Record<string, string> = {};
  if (!storage) return out;
  try {
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (!key || !isLearningKey(key)) continue;
      const value = storage.getItem(key);
      if (value !== null) out[key] = value;
    }
  } catch {
    // Storage blocked: nothing to back up.
  }
  return out;
}

export function buildBackup(now: Date = new Date(), storage: Storage | null = rawStorage()): LearningBackup {
  return {
    app: BACKUP_APP_ID,
    version: BACKUP_FORMAT_VERSION,
    exportedAt: now.toISOString(),
    data: collectLearningData(storage)
  };
}

/** Validates a parsed backup file; returns its data or an error message. */
export function parseBackup(text: string): { ok: true; data: Record<string, string> } | { ok: false; error: string } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, error: '檔案不是有效的 JSON。' };
  }
  if (!value || typeof value !== 'object') return { ok: false, error: '檔案內容格式不正確。' };
  const rec = value as Record<string, unknown>;
  if (rec.app !== BACKUP_APP_ID) return { ok: false, error: '這不是玅境法軒的學習紀錄檔。' };
  if (typeof rec.version !== 'number' || rec.version > BACKUP_FORMAT_VERSION) {
    return { ok: false, error: '這個紀錄檔來自較新的版本，請先重新整理網頁再匯入。' };
  }
  if (!rec.data || typeof rec.data !== 'object' || Array.isArray(rec.data)) {
    return { ok: false, error: '紀錄檔沒有資料。' };
  }
  const data: Record<string, string> = {};
  for (const [key, raw] of Object.entries(rec.data as Record<string, unknown>)) {
    if (typeof raw === 'string' && isLearningKey(key) && raw.length <= 5_000_000) data[key] = raw;
  }
  return { ok: true, data };
}

/** Merges one key's incoming value with the local one. */
export function mergeLearningValue(key: string, local: string | null, incoming: string): string | null {
  const merger = MERGERS.get(key);
  if (merger) return merger(local, incoming);
  return local === null ? incoming : local;
}

/**
 * Merges a whole data set into storage. Returns how many keys changed.
 *
 * Listeners are told afterwards so open views and the player re-read storage.
 */
export function mergeLearningData(
  incoming: Record<string, string>,
  storage: Storage | null = rawStorage()
): number {
  if (!storage) return 0;
  let changed = 0;
  for (const [key, value] of Object.entries(incoming)) {
    if (!isLearningKey(key)) continue;
    let local: string | null = null;
    try {
      local = storage.getItem(key);
    } catch {
      local = null;
    }
    const merged = mergeLearningValue(key, local, value);
    if (merged === null || merged === local) continue;
    try {
      storage.setItem(key, merged);
      changed += 1;
    } catch {
      // Quota: keep going with the rest.
    }
  }
  if (changed > 0) notifyLearningDataReplaced();
  return changed;
}

/* ------------------------------------------------------------------ *
 * "Data replaced from outside" channel
 * ------------------------------------------------------------------ */

const replacedListeners = new Set<() => void>();

/**
 * Called after a restore or a sync merge. The audio provider keeps its maps in
 * refs between writes; without this it would write its older copy back over
 * the merged one on the next save.
 */
export function subscribeLearningDataReplaced(listener: () => void): () => void {
  replacedListeners.add(listener);
  return () => {
    replacedListeners.delete(listener);
  };
}

export function notifyLearningDataReplaced(): void {
  replacedListeners.forEach((listener) => listener());
  notifyStoredLearningData();
  notifyRecentCourses();
  notifyNotes();
  notifyChosenPath();
  notifyListening();
}

/* ------------------------------------------------------------------ *
 * Persistent storage
 * ------------------------------------------------------------------ */

let persistRequested = false;

/**
 * Asks the browser not to evict this site's storage.
 *
 * Granted silently in Chrome for engaged sites and for home-screen web apps;
 * Safari answers but still applies its 7-day rule to plain tabs, which is why
 * the settings dialog also suggests adding the site to the home screen.
 */
export async function requestPersistentStorage(): Promise<boolean | null> {
  if (persistRequested) return null;
  persistRequested = true;
  try {
    if (typeof navigator === 'undefined' || !navigator.storage?.persist) return null;
    if (await navigator.storage.persisted?.()) return true;
    return await navigator.storage.persist();
  } catch {
    return null;
  }
}

export async function isStoragePersisted(): Promise<boolean | null> {
  try {
    if (typeof navigator === 'undefined' || !navigator.storage?.persisted) return null;
    return await navigator.storage.persisted();
  } catch {
    return null;
  }
}

/** True when running as an installed home-screen app (no Safari eviction). */
export function isStandaloneApp(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    if (window.matchMedia?.('(display-mode: standalone)').matches) return true;
  } catch {}
  return Boolean((navigator as Navigator & { standalone?: boolean }).standalone);
}

function rawStorage(): Storage | null {
  return browserStorage() ? (window.localStorage as Storage) : null;
}

/** File name for an export, dated in the reader's local calendar. */
export function backupFileName(now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `玅境法軒-學習紀錄-${y}-${m}-${d}.json`;
}
