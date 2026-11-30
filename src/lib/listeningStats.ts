/**
 * Two small listening records kept on the device (learning audit items 13, 14):
 *
 * - how many times each episode has been heard to the end (「已聽 2 遍」), so
 *   relistening, which is how teachings are studied, is visible;
 * - minutes listened per day, for a gentle weekly rhythm on the home page.
 *
 * Both are counters, merged by taking the larger value per entry
 * (`mergeMaxNumberMap` in learningBackup), and both stay on the device unless
 * the reader backs up or syncs.
 */
import { browserStorage, type SafeStorage } from './playbackStore';
import { taipeiDay } from './usageEvents';

export const PLAY_COUNTS_KEY = 'fayun_play_counts_v1';
export const LISTEN_LOG_KEY = 'fayun_listen_log_v1';
/** Hides the weekly rhythm for readers who would rather not see numbers. */
export const RHYTHM_HIDDEN_KEY = 'fayun_rhythm_hidden';

const MAX_PLAY_COUNTS = 5000;
const LOG_DAYS = 120;

type CountMap = Record<string, number>;

function readCounts(storage: SafeStorage | null, key: string): CountMap {
  if (!storage) return {};
  try {
    const raw = storage.getItem(key);
    if (!raw) return {};
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const out: CountMap = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) out[k] = n;
    }
    return out;
  } catch {
    return {};
  }
}

function writeCounts(storage: SafeStorage | null, key: string, map: CountMap): void {
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(map));
  } catch {}
}

const listeners = new Set<() => void>();
export function subscribeListening(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === PLAY_COUNTS_KEY || e.key === LISTEN_LOG_KEY || e.key === RHYTHM_HIDDEN_KEY) {
      listener();
    }
  };
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage);
  };
}
export function notifyListening(): void {
  listeners.forEach((l) => l());
}

/* ------------------------------------------------------------------ *
 * Play counts
 * ------------------------------------------------------------------ */

export function playCountKey(courseId: number, episode: string): string {
  return `${Math.trunc(courseId)}/${episode}`;
}

/** Adds one completed listen of an episode. */
export function incrementPlayCount(
  courseId: number,
  episode: string,
  storage: SafeStorage | null = browserStorage()
): number {
  if (!storage || !episode || !Number.isFinite(courseId)) return 0;
  const map = readCounts(storage, PLAY_COUNTS_KEY);
  const key = playCountKey(courseId, episode);
  map[key] = (map[key] || 0) + 1;
  let kept = map;
  const keys = Object.keys(map);
  if (keys.length > MAX_PLAY_COUNTS) {
    // Drop single listens first: they say the least.
    kept = Object.fromEntries(
      keys
        .sort((a, b) => map[b] - map[a])
        .slice(0, MAX_PLAY_COUNTS)
        .map((k) => [k, map[k]])
    );
    kept[key] = map[key];
  }
  writeCounts(storage, PLAY_COUNTS_KEY, kept);
  notifyListening();
  return map[key];
}

let countsRaw: string | null | undefined;
let countsValue: CountMap = {};
const EMPTY: Readonly<CountMap> = Object.freeze({});

export function getPlayCountsSnapshot(): Readonly<CountMap> {
  const storage = browserStorage();
  let raw: string | null = null;
  try {
    raw = storage?.getItem(PLAY_COUNTS_KEY) ?? null;
  } catch {
    raw = null;
  }
  if (raw !== countsRaw) {
    countsRaw = raw;
    countsValue = readCounts(storage, PLAY_COUNTS_KEY);
  }
  return countsValue;
}

export function getPlayCountsServerSnapshot(): Readonly<CountMap> {
  return EMPTY;
}

/* ------------------------------------------------------------------ *
 * Minutes per day
 * ------------------------------------------------------------------ */

/** Adds listened seconds to today's (Asia/Taipei) total and trims old days. */
export function addListenSeconds(
  seconds: number,
  storage: SafeStorage | null = browserStorage(),
  now: number = Date.now()
): void {
  if (!storage || !(seconds > 0)) return;
  const map = readCounts(storage, LISTEN_LOG_KEY);
  const day = taipeiDay(now);
  map[day] = Math.round((map[day] || 0) + seconds);
  const oldest = taipeiDay(now - LOG_DAYS * 86400_000);
  for (const d of Object.keys(map)) if (d < oldest) delete map[d];
  writeCounts(storage, LISTEN_LOG_KEY, map);
  notifyListening();
}

export interface RhythmSummary {
  /** Minutes in the last 7 days, today included. */
  weekMinutes: number;
  /** Minutes in the 7 days before that. */
  lastWeekMinutes: number;
  /** The last 30 days, oldest first: whether anything was heard that day. */
  days: { day: string; minutes: number }[];
  /** Days with listening among the last 30. */
  activeDays: number;
}

export function summarizeRhythm(log: Readonly<CountMap>, now: number = Date.now()): RhythmSummary {
  const days: { day: string; minutes: number }[] = [];
  for (let i = 29; i >= 0; i -= 1) {
    const day = taipeiDay(now - i * 86400_000);
    days.push({ day, minutes: Math.round((log[day] || 0) / 60) });
  }
  let week = 0;
  let lastWeek = 0;
  for (let i = 0; i < 14; i += 1) {
    const seconds = log[taipeiDay(now - i * 86400_000)] || 0;
    if (i < 7) week += seconds;
    else lastWeek += seconds;
  }
  return {
    weekMinutes: Math.round(week / 60),
    lastWeekMinutes: Math.round(lastWeek / 60),
    days,
    activeDays: days.filter((d) => d.minutes > 0).length
  };
}

let logRaw: string | null | undefined;
let logValue: CountMap = {};

export function getListenLogSnapshot(): Readonly<CountMap> {
  const storage = browserStorage();
  let raw: string | null = null;
  try {
    raw = storage?.getItem(LISTEN_LOG_KEY) ?? null;
  } catch {
    raw = null;
  }
  if (raw !== logRaw) {
    logRaw = raw;
    logValue = readCounts(storage, LISTEN_LOG_KEY);
  }
  return logValue;
}

export function getListenLogServerSnapshot(): Readonly<CountMap> {
  return EMPTY;
}

export function getRhythmHiddenSnapshot(): boolean {
  try {
    return browserStorage()?.getItem(RHYTHM_HIDDEN_KEY) === '1';
  } catch {
    return false;
  }
}

export function setRhythmHidden(hidden: boolean, storage: SafeStorage | null = browserStorage()): void {
  if (!storage) return;
  try {
    storage.setItem(RHYTHM_HIDDEN_KEY, hidden ? '1' : '0');
  } catch {}
  notifyListening();
}
