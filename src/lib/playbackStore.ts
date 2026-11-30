/**
 * Browser-side persistence for listening progress, bookmarks and player
 * preferences.
 *
 * Everything here is deliberately framework-free and storage-injectable so the
 * pruning and clamping rules can be unit-tested without a DOM. The React
 * components treat these functions as the single source of truth: a component
 * never reads `localStorage` directly, which is what keeps the key names, the
 * validation rules and the size caps in one place.
 *
 * Why a cap at all: the catalog has 684 courses and some have hundreds of
 * episodes. A naive `fayun_progress` blob would grow without limit until Safari
 * (5 MB per origin) starts throwing QuotaExceededError on every write — and the
 * writes happen every few seconds during playback, so a single overflow would
 * spam the console forever. Records are therefore pruned oldest-first.
 */

export const PROGRESS_KEY = 'fayun_progress_v1';
export const FAVORITES_KEY = 'fayun_favorites_v1';
export const PLAYER_PREFS_KEY = 'fayun_player_prefs_v1';
export const COMPLETED_KEY = 'fayun_completed_v1';

/** How many distinct courses may keep a resume point. */
export const MAX_PROGRESS_COURSES = 200;
/** How many episodes per course may keep a resume point. */
export const MAX_PROGRESS_EPISODES = 400;
export const MAX_FAVORITES = 500;
/** How many courses may keep a list of finished episodes. */
export const MAX_COMPLETED_COURSES = 200;
/** Finished episodes kept per course (本地分 alone has 969). */
export const MAX_COMPLETED_EPISODES = 2000;

/**
 * A position closer than this to either end is not worth resuming.
 *
 * Restarting a 3-second sliver is noise, and "resume at 0:02" looks broken;
 * resuming within the last few seconds just triggers an immediate advance.
 */
export const RESUME_MIN_SECONDS = 15;
export const RESUME_END_GUARD_SECONDS = 30;

export interface EpisodeProgress {
  /** Last known playhead, in seconds. */
  t: number;
  /** Episode duration in seconds, when known (0 when metadata never loaded). */
  d: number;
  /** Epoch ms of the last update, used for pruning and "continue" ordering. */
  at: number;
}

/** courseId -> (episode filename -> progress). */
export type ProgressMap = Record<string, Record<string, EpisodeProgress>>;

export interface FavoriteRecord {
  id: number;
  name: string;
  at: number;
}

export type RepeatMode = 'off' | 'one' | 'all';

export interface PlayerPrefs {
  rate: number;
  volume: number;
  muted: boolean;
  repeat: RepeatMode;
}

export const DEFAULT_PLAYER_PREFS: PlayerPrefs = {
  rate: 1,
  volume: 1,
  muted: false,
  // Lectures are heard in order: after the last episode playback stops
  // instead of wrapping back to episode 1 (the old default).
  repeat: 'off'
};

/** The subset of the Web Storage API this module needs. */
export interface SafeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Returns `localStorage` when available, otherwise null (SSR, private mode). */
export function browserStorage(): SafeStorage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    // Accessing localStorage itself throws when storage is blocked by policy.
    return null;
  }
}

function readJson(storage: SafeStorage | null, key: string): unknown {
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function writeJson(storage: SafeStorage | null, key: string, value: unknown): boolean {
  if (!storage) return false;
  try {
    storage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function finiteNonNegative(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return n;
}

/** Stable, storage-safe key for a course id. */
function courseKey(courseId: number): string {
  return String(Math.trunc(courseId));
}

/**
 * Reads the whole progress map, discarding any entry that does not survive
 * validation.
 *
 * `localStorage` is user-writable and survives upgrades, so a hand-edited or
 * half-written value must not reach the render path: a non-numeric `t` would
 * render "NaN:NaN" and could seek a media element to NaN (which throws).
 */
export function readProgressMap(storage: SafeStorage | null = browserStorage()): ProgressMap {
  const raw = readJson(storage, PROGRESS_KEY);
  if (!raw || typeof raw !== 'object') return {};

  const out: ProgressMap = {};
  for (const [cid, episodes] of Object.entries(raw as Record<string, unknown>)) {
    if (!episodes || typeof episodes !== 'object') continue;
    const cleaned: Record<string, EpisodeProgress> = {};
    for (const [filename, value] of Object.entries(episodes as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue;
      const rec = value as Record<string, unknown>;
      const t = finiteNonNegative(rec.t);
      const d = finiteNonNegative(rec.d);
      const at = finiteNonNegative(rec.at);
      if (t <= 0 || at <= 0) continue;
      // A position past the end of a known duration is stale (the file was
      // replaced, or the duration shrank); do not offer to resume there.
      if (d > 0 && t >= d) continue;
      cleaned[filename] = { t, d, at };
    }
    if (Object.keys(cleaned).length > 0) out[cid] = cleaned;
  }
  return out;
}

/**
 * Drops the oldest course records once the map exceeds the cap.
 *
 * Mutates the provided map (which callers own) and returns it for chaining.
 */
export function pruneProgressMap(map: ProgressMap, maxCourses = MAX_PROGRESS_COURSES): ProgressMap {
  const ids = Object.keys(map);
  if (ids.length <= maxCourses) return map;

  const ranked = ids
    .map((id) => {
      const episodes = map[id] || {};
      const newest = Object.values(episodes).reduce((acc, e) => Math.max(acc, e.at), 0);
      return { id, newest };
    })
    .sort((a, b) => b.newest - a.newest);

  for (const { id } of ranked.slice(maxCourses)) {
    delete map[id];
  }
  return map;
}

export function getEpisodeProgress(
  map: ProgressMap,
  courseId: number,
  filename: string
): EpisodeProgress | null {
  return map[courseKey(courseId)]?.[filename] ?? null;
}

/**
 * Decides where playback should start for an episode.
 *
 * Returns 0 when there is nothing worth resuming, so callers can apply the
 * result unconditionally without an extra branch.
 */
export function resumeTimeFor(progress: EpisodeProgress | null): number {
  if (!progress) return 0;
  const { t, d } = progress;
  if (!Number.isFinite(t) || t < RESUME_MIN_SECONDS) return 0;
  if (d > 0 && t >= d - RESUME_END_GUARD_SECONDS) return 0;
  return t;
}

/**
 * Records a playhead position.
 *
 * Returns a NEW map rather than mutating, so React state identity changes and
 * the write can be skipped when nothing moved. `at` is injectable for tests.
 */
export function setEpisodeProgress(
  map: ProgressMap,
  courseId: number,
  filename: string,
  position: number,
  duration: number,
  now: number = Date.now()
): ProgressMap {
  const t = finiteNonNegative(position);
  const d = finiteNonNegative(duration);
  if (!filename) return map;

  const key = courseKey(courseId);
  const episodes: Record<string, EpisodeProgress> = { ...(map[key] || {}) };

  // A finished episode must not keep a resume point, otherwise "resume" would
  // jump to the end and immediately advance to the next episode.
  if (t <= 0 || (d > 0 && t >= d - 1)) {
    delete episodes[filename];
  } else {
    episodes[filename] = { t, d, at: now };
  }

  const next: ProgressMap = { ...map };
  if (Object.keys(episodes).length === 0) {
    delete next[key];
  } else {
    // Bound the per-course episode count: keep the most recent positions.
    const trimmed: Record<string, EpisodeProgress> = {};
    Object.entries(episodes)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, MAX_PROGRESS_EPISODES)
      .forEach(([name, value]) => {
        trimmed[name] = value;
      });
    next[key] = trimmed;
  }

  return pruneProgressMap(next);
}

export function saveProgressMap(
  map: ProgressMap,
  storage: SafeStorage | null = browserStorage()
): boolean {
  const ok = writeJson(storage, PROGRESS_KEY, map);
  progressListeners.forEach((listener) => listener());
  return ok;
}

/**
 * Subscription channel for progress changes.
 *
 * The audio provider writes progress every few seconds, and one component (the
 * home page's "continue listening" card) has to react to it. Publishing the
 * cache write here is what lets that component read the value through
 * `useSyncExternalStore` — reading it in an effect and copying it into state
 * would be a `setState` in an effect, and a cross-tab write would then need a
 * second notification path.
 */
const progressListeners = new Set<() => void>();

export function subscribeProgress(listener: () => void): () => void {
  progressListeners.add(listener);
  return () => {
    progressListeners.delete(listener);
  };
}

/**
 * Stable snapshot of the newest resume point across all courses.
 *
 * `useSyncExternalStore` requires the same object identity while the underlying
 * data is unchanged, so the derived record is memoised against the raw JSON
 * string. Re-parsing on every call would hand React a fresh object each time
 * and loop. Returns null when there is nothing worth resuming.
 */
let snapshotRaw: string | undefined;
let snapshotValue: HomeResumePoint | null = null;

export interface HomeResumePoint {
  courseId: number;
  filename: string;
  position: number;
  duration: number;
  /** Timestamp of the last save, used only for ordering. */
  at: number;
  /**
   * True when the newest activity is a finished episode: the home card then
   * offers the next episode instead of a position in this one.
   */
  finished?: boolean;
}

export function getResumeSnapshot(): HomeResumePoint | null {
  const storage = browserStorage();
  let raw: string | null = null;
  let rawDone: string | null = null;
  try {
    raw = storage?.getItem(PROGRESS_KEY) ?? null;
    rawDone = storage?.getItem(COMPLETED_KEY) ?? null;
  } catch {
    raw = null;
    rawDone = null;
  }

  const key = `${raw}\u0000${rawDone}`;
  if (key === snapshotRaw) return snapshotValue;
  snapshotRaw = key;

  let map: ProgressMap = {};
  try {
    map = raw ? (JSON.parse(raw) as ProgressMap) : {};
  } catch {
    map = {};
  }

  const latest = mostRecentProgress(map);
  const done = mostRecentCompleted(readCompletedMap(storage));
  const position = latest ? resumeTimeFor(latest.progress) : 0;

  // A finished episode newer than any resume point means the reader got to the
  // end of one talk: the useful next step is the following episode.
  if (done && (!latest || position <= 0 || done.at > latest.progress.at)) {
    snapshotValue = {
      courseId: done.courseId,
      filename: done.filename,
      position: 0,
      duration: 0,
      at: done.at,
      finished: true
    };
    return snapshotValue;
  }

  snapshotValue =
    latest && position > 0
      ? {
          courseId: latest.courseId,
          filename: latest.filename,
          position,
          duration: latest.progress.d,
          at: latest.progress.at
        }
      : null;
  return snapshotValue;
}

/**
 * Server-rendering snapshot: always null.
 *
 * The server has no localStorage, and rendering `null` on both sides' first
 * pass is what keeps hydration consistent; the real value arrives immediately
 * after via the subscription.
 */
export function getResumeServerSnapshot(): HomeResumePoint | null {
  return null;
}

/**
 * Stable per-course snapshot of in-progress episodes, keyed by the filename
 * the player stores (display name when there is one).
 *
 * Memoised against the raw JSON like `getResumeSnapshot`, and per course, so
 * `useSyncExternalStore` sees the same object until this course's entries
 * actually change. Finished episodes are not in the map (they are deleted on
 * completion), so this only describes partly heard episodes.
 */
const EMPTY_COURSE_PROGRESS: Readonly<Record<string, EpisodeProgress>> = Object.freeze({});
let courseSnapshotRaw: string | null | undefined;
let courseSnapshotMap: ProgressMap = {};
const courseSnapshotCache = new Map<number, Readonly<Record<string, EpisodeProgress>>>();

export function getCourseProgressSnapshot(courseId: number): Readonly<Record<string, EpisodeProgress>> {
  const storage = browserStorage();
  let raw: string | null = null;
  try {
    raw = storage?.getItem(PROGRESS_KEY) ?? null;
  } catch {
    raw = null;
  }

  if (raw !== courseSnapshotRaw) {
    courseSnapshotRaw = raw;
    courseSnapshotMap = readProgressMap(storage);
    // Keep an unchanged course's object so its subscribers do not re-render.
    for (const [id, cached] of courseSnapshotCache) {
      const fresh = courseSnapshotMap[courseKey(id)];
      if (!fresh || JSON.stringify(fresh) !== JSON.stringify(cached)) {
        courseSnapshotCache.delete(id);
      }
    }
  }

  const cached = courseSnapshotCache.get(courseId);
  if (cached) return cached;
  const value = courseSnapshotMap[courseKey(courseId)] ?? EMPTY_COURSE_PROGRESS;
  courseSnapshotCache.set(courseId, value);
  return value;
}

export function getCourseProgressServerSnapshot(): Readonly<Record<string, EpisodeProgress>> {
  return EMPTY_COURSE_PROGRESS;
}

/** Newest episode of a course that is worth resuming, or null. */
export function latestEpisodeFor(
  map: ProgressMap,
  courseId: number
): { filename: string; progress: EpisodeProgress } | null {
  const episodes = map[courseKey(courseId)];
  if (!episodes) return null;
  let best: { filename: string; progress: EpisodeProgress } | null = null;
  for (const [filename, progress] of Object.entries(episodes)) {
    if (resumeTimeFor(progress) <= 0) continue;
    if (!best || progress.at > best.progress.at) best = { filename, progress };
  }
  return best;
}

/**
 * Most recently played episode across every course.
 *
 * Powers the home page "continue" card, which must survive a reload even when
 * the last selected course is not the one that was actually played.
 */
export function mostRecentProgress(
  map: ProgressMap
): { courseId: number; filename: string; progress: EpisodeProgress } | null {
  let best: { courseId: number; filename: string; progress: EpisodeProgress } | null = null;
  for (const [cid, episodes] of Object.entries(map)) {
    const courseId = Number(cid);
    if (!Number.isFinite(courseId)) continue;
    for (const [filename, progress] of Object.entries(episodes)) {
      if (resumeTimeFor(progress) <= 0) continue;
      if (!best || progress.at > best.progress.at) best = { courseId, filename, progress };
    }
  }
  return best;
}

/* ------------------------------------------------------------------ *
 * Finished episodes
 * ------------------------------------------------------------------ */

/**
 * courseId -> (episode filename -> epoch ms when it was finished).
 *
 * Kept apart from the progress map: a finished episode has no resume point,
 * so the progress map deletes it, and the episode list then could not tell
 * "heard to the end" from "never played". A separate, larger cap also keeps a
 * 969-episode course's history from crowding out resume points.
 */
export type CompletedMap = Record<string, Record<string, number>>;

export function readCompletedMap(storage: SafeStorage | null = browserStorage()): CompletedMap {
  const raw = readJson(storage, COMPLETED_KEY);
  if (!raw || typeof raw !== 'object') return {};
  const out: CompletedMap = {};
  for (const [cid, episodes] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^\d+$/.test(cid) || !episodes || typeof episodes !== 'object') continue;
    const cleaned: Record<string, number> = {};
    for (const [filename, at] of Object.entries(episodes as Record<string, unknown>)) {
      const when = finiteNonNegative(at);
      if (filename && when > 0) cleaned[filename] = when;
    }
    if (Object.keys(cleaned).length > 0) out[cid] = cleaned;
  }
  return out;
}

/** Returns a new map with the episode marked finished (or the same map if unchanged). */
export function markEpisodeCompleted(
  map: CompletedMap,
  courseId: number,
  filename: string,
  now: number = Date.now()
): CompletedMap {
  if (!filename || !Number.isFinite(courseId)) return map;
  const key = courseKey(courseId);
  const episodes: Record<string, number> = { ...(map[key] || {}), [filename]: now };
  const names = Object.keys(episodes);
  let trimmed = episodes;
  if (names.length > MAX_COMPLETED_EPISODES) {
    trimmed = {};
    names
      .sort((a, b) => episodes[b] - episodes[a])
      .slice(0, MAX_COMPLETED_EPISODES)
      .forEach((name) => {
        trimmed[name] = episodes[name];
      });
  }
  const next: CompletedMap = { ...map, [key]: trimmed };
  const ids = Object.keys(next);
  if (ids.length > MAX_COMPLETED_COURSES) {
    const newest = (id: string) => Object.values(next[id]).reduce((acc, at) => Math.max(acc, at), 0);
    ids
      .sort((a, b) => newest(b) - newest(a))
      .slice(MAX_COMPLETED_COURSES)
      .forEach((id) => delete next[id]);
  }
  return next;
}

export function saveCompletedMap(
  map: CompletedMap,
  storage: SafeStorage | null = browserStorage()
): boolean {
  const ok = writeJson(storage, COMPLETED_KEY, map);
  // Same channel as progress: every reader of one also cares about the other.
  progressListeners.forEach((listener) => listener());
  return ok;
}

/** Most recently finished episode across every course. */
export function mostRecentCompleted(
  map: CompletedMap
): { courseId: number; filename: string; at: number } | null {
  let best: { courseId: number; filename: string; at: number } | null = null;
  for (const [cid, episodes] of Object.entries(map)) {
    const courseId = Number(cid);
    if (!Number.isFinite(courseId)) continue;
    for (const [filename, at] of Object.entries(episodes)) {
      if (!best || at > best.at) best = { courseId, filename, at };
    }
  }
  return best;
}

/**
 * Whether an episode counts as heard to the end for the list: finished, and
 * not started again since (a newer resume point wins).
 */
export function isEpisodeFinished(
  completedAt: number | undefined,
  progress: EpisodeProgress | undefined
): boolean {
  if (!completedAt) return false;
  if (progress && progress.at > completedAt && resumeTimeFor(progress) > 0) return false;
  return true;
}

/** Stable per-course snapshot of finished episodes, for useSyncExternalStore. */
const EMPTY_COURSE_COMPLETED: Readonly<Record<string, number>> = Object.freeze({});
let completedSnapshotRaw: string | null | undefined;
let completedSnapshotMap: CompletedMap = {};
const completedSnapshotCache = new Map<number, Readonly<Record<string, number>>>();

export function getCourseCompletedSnapshot(courseId: number): Readonly<Record<string, number>> {
  const storage = browserStorage();
  let raw: string | null = null;
  try {
    raw = storage?.getItem(COMPLETED_KEY) ?? null;
  } catch {
    raw = null;
  }
  if (raw !== completedSnapshotRaw) {
    completedSnapshotRaw = raw;
    completedSnapshotMap = readCompletedMap(storage);
    for (const [id, cached] of completedSnapshotCache) {
      const fresh = completedSnapshotMap[courseKey(id)];
      if (!fresh || JSON.stringify(fresh) !== JSON.stringify(cached)) {
        completedSnapshotCache.delete(id);
      }
    }
  }
  const cached = completedSnapshotCache.get(courseId);
  if (cached) return cached;
  const value = completedSnapshotMap[courseKey(courseId)] ?? EMPTY_COURSE_COMPLETED;
  completedSnapshotCache.set(courseId, value);
  return value;
}

export function getCourseCompletedServerSnapshot(): Readonly<Record<string, number>> {
  return EMPTY_COURSE_COMPLETED;
}

/* ------------------------------------------------------------------ *
 * Favorites
 * ------------------------------------------------------------------ */

export function readFavorites(storage: SafeStorage | null = browserStorage()): FavoriteRecord[] {
  const raw = readJson(storage, FAVORITES_KEY);
  if (!Array.isArray(raw)) return [];

  const seen = new Set<number>();
  const out: FavoriteRecord[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'number' ? rec.id : Number(rec.id);
    if (!Number.isFinite(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: typeof rec.name === 'string' ? rec.name : '',
      at: finiteNonNegative(rec.at) || Date.now()
    });
  }
  return out.slice(0, MAX_FAVORITES);
}

export function isFavorite(favorites: FavoriteRecord[], courseId: number): boolean {
  return favorites.some((f) => f.id === courseId);
}

/**
 * Toggles a course in the favorites list, newest first.
 *
 * Capped at MAX_FAVORITES so the header chip list and the JSON blob both stay
 * bounded; the oldest entry is dropped rather than refusing the new one, since
 * the user just expressed interest in the new course.
 */
export function toggleFavorite(
  favorites: FavoriteRecord[],
  courseId: number,
  name: string,
  now: number = Date.now()
): FavoriteRecord[] {
  if (isFavorite(favorites, courseId)) {
    return favorites.filter((f) => f.id !== courseId);
  }
  return [{ id: courseId, name, at: now }, ...favorites].slice(0, MAX_FAVORITES);
}

export function saveFavorites(
  favorites: FavoriteRecord[],
  storage: SafeStorage | null = browserStorage()
): boolean {
  const ok = writeJson(storage, FAVORITES_KEY, favorites);
  favoriteListeners.forEach((listener) => listener());
  return ok;
}

/**
 * Subscription channel for the favorites list.
 *
 * The list is read back after mount and written on every toggle. Mirrored into
 * `useState` by an effect that was two sources of truth (and a `setState` in an
 * effect); publishing the write here lets the reader subscribe with
 * `useSyncExternalStore` instead.
 */
const favoriteListeners = new Set<() => void>();

export function subscribeFavorites(listener: () => void): () => void {
  favoriteListeners.add(listener);
  return () => {
    favoriteListeners.delete(listener);
  };
}

/**
 * Tells every progress and favorites subscriber to re-read storage. Used after
 * a restore or a sync merge wrote storage behind the stores' backs.
 */
export function notifyStoredLearningData(): void {
  progressListeners.forEach((listener) => listener());
  favoriteListeners.forEach((listener) => listener());
}

const EMPTY_FAVORITES: FavoriteRecord[] = [];
let favoritesSnapshotRaw: string | null | undefined;
let favoritesSnapshotValue: FavoriteRecord[] = EMPTY_FAVORITES;

/**
 * Snapshot of the stored favorites.
 *
 * Memoised against the raw JSON string: `useSyncExternalStore` loops forever if
 * the snapshot gets a new identity while the underlying data is unchanged, and
 * `readFavorites` builds a new array on every call.
 */
export function getFavoritesSnapshot(): FavoriteRecord[] {
  const storage = browserStorage();
  let raw: string | null = null;
  try {
    raw = storage?.getItem(FAVORITES_KEY) ?? null;
  } catch {
    raw = null;
  }

  if (raw === favoritesSnapshotRaw) return favoritesSnapshotValue;
  favoritesSnapshotRaw = raw;
  favoritesSnapshotValue = readFavorites(storage);
  return favoritesSnapshotValue;
}

/** The server has no storage, so SSR renders no favorites. */
export function getFavoritesServerSnapshot(): FavoriteRecord[] {
  return EMPTY_FAVORITES;
}

/* ------------------------------------------------------------------ *
 * Player preferences
 * ------------------------------------------------------------------ */

const REPEAT_MODES: RepeatMode[] = ['off', 'one', 'all'];
/**
 * Playback speed.
 *
 * The preset buttons cover the speeds most listeners use for dharma talks
 * (slightly slower to slightly faster). The stepper next to the number moves
 * the speed in RATE_STEP increments between RATE_MIN and RATE_MAX, so any value
 * on that grid is a valid choice, not only a preset.
 *
 * Older builds offered 0.75 / 1 / 1.25 / 1.5 / 2. All of those sit on the 0.05
 * grid inside the range, so a speed saved by an older build is restored as is.
 */
export const RATE_PRESETS: readonly number[] = [0.8, 0.9, 1, 1.1, 1.25];
export const RATE_MIN = 0.5;
export const RATE_MAX = 2;
export const RATE_STEP = 0.05;

/**
 * Snaps a speed to the RATE_STEP grid and clamps it to the supported range.
 * Returns null for anything that is not a finite number. Rounding through
 * hundredths keeps float noise (1.1 + 0.05 = 1.1500000000000001) out of the
 * stored value and the label.
 */
export function normalizeRate(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const n = typeof value === 'number' ? value : Number(value.trim() === '' ? NaN : value);
  if (!Number.isFinite(n)) return null;
  const snapped = Math.round(n / RATE_STEP) * RATE_STEP;
  const clamped = Math.max(RATE_MIN, Math.min(RATE_MAX, snapped));
  return Math.round(clamped * 100) / 100;
}

/** The speed one stepper click away (direction +1 faster, -1 slower). */
export function stepRate(current: number, direction: 1 | -1): number {
  const base = normalizeRate(current) ?? DEFAULT_PLAYER_PREFS.rate;
  return normalizeRate(base + direction * RATE_STEP) ?? base;
}

/** Label for a speed: 1 -> "1.0", 1.25 -> "1.25", 0.8 -> "0.8". */
export function formatRate(rate: number): string {
  const r = normalizeRate(rate) ?? DEFAULT_PLAYER_PREFS.rate;
  return Number.isInteger(r) ? r.toFixed(1) : String(r);
}

export function readPlayerPrefs(storage: SafeStorage | null = browserStorage()): PlayerPrefs {
  const raw = readJson(storage, PLAYER_PREFS_KEY);
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_PLAYER_PREFS };
  const rec = raw as Record<string, unknown>;

  // A stored speed outside the supported range is treated as corrupt and
  // reset, rather than clamped to an extreme the listener never picked.
  const rateRaw = typeof rec.rate === 'number' || typeof rec.rate === 'string' ? Number(rec.rate) : NaN;
  const rate =
    rateRaw >= RATE_MIN && rateRaw <= RATE_MAX
      ? (normalizeRate(rateRaw) ?? DEFAULT_PLAYER_PREFS.rate)
      : DEFAULT_PLAYER_PREFS.rate;
  const volumeRaw = Number(rec.volume);
  const volume = Number.isFinite(volumeRaw)
    ? Math.max(0, Math.min(1, volumeRaw))
    : DEFAULT_PLAYER_PREFS.volume;

  return {
    rate,
    volume,
    muted: rec.muted === true,
    repeat: REPEAT_MODES.includes(rec.repeat as RepeatMode)
      ? (rec.repeat as RepeatMode)
      : DEFAULT_PLAYER_PREFS.repeat
  };
}

export function savePlayerPrefs(
  prefs: PlayerPrefs,
  storage: SafeStorage | null = browserStorage()
): boolean {
  return writeJson(storage, PLAYER_PREFS_KEY, prefs);
}

export function nextRepeatMode(mode: RepeatMode): RepeatMode {
  const idx = REPEAT_MODES.indexOf(mode);
  return REPEAT_MODES[(idx + 1) % REPEAT_MODES.length];
}

/** Human-readable label for the repeat control. */
export const REPEAT_LABELS: Record<RepeatMode, string> = {
  off: '依序播放，播完本課停止',
  one: '單集循環',
  all: '全部循環（播完回到第 1 集）'
};

/* ------------------------------------------------------------------ *
 * Sleep timer
 * ------------------------------------------------------------------ */

export interface SleepTimerState {
  /** Epoch ms when playback should stop, or null when no timer is armed. */
  endsAt: number | null;
  /** True when the timer should fire at the end of the current episode. */
  endOfEpisode: boolean;
}

export const SLEEP_OFF: SleepTimerState = { endsAt: null, endOfEpisode: false };

/** Formats the remaining time on the sleep timer for the player bar. */
export function formatSleepRemaining(endsAt: number | null, now: number = Date.now()): string {
  if (!endsAt) return '';
  const remaining = Math.max(0, Math.ceil((endsAt - now) / 1000));
  const m = Math.floor(remaining / 60);
  const s = remaining % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

/** Clock time (local) at which the timer will stop, e.g. "23:40". */
export function sleepStopClock(endsAt: number): string {
  const d = new Date(endsAt);
  return `${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`;
}
