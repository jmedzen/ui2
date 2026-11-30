/**
 * Course-level progress: how far a learner is through a whole course, which
 * episode comes next, and the list of courses in progress for the home page.
 *
 * Everything here is derived from the two per-episode stores in
 * `playbackStore` (resume points and finished episodes). The only new data is
 * the number of episodes each course really has, recorded when its list is
 * discovered: the catalog's `total_episodes` can be stale (478 vs 969 for
 * 本地分), and the home page must not need a network request per course.
 */
import {
  COMPLETED_KEY,
  PROGRESS_KEY,
  browserStorage,
  isEpisodeFinished,
  readCompletedMap,
  readProgressMap,
  resumeTimeFor,
  subscribeProgress,
  type CompletedMap,
  type EpisodeProgress,
  type ProgressMap,
  type SafeStorage
} from './playbackStore';

export const COURSE_META_KEY = 'fayun_course_meta_v1';
const MAX_COURSE_META = 400;

export interface CourseNextStep {
  /** 0-based index into the course's episode list. */
  index: number;
  /** Storage key of that episode (display name or filename). */
  key: string;
  /** Where to start, in seconds (0 = from the top). */
  position: number;
  /** Why this is next: resume a partly heard one, the one after the last finished, or the first. */
  reason: 'resume' | 'next' | 'start';
}

export interface CourseProgressSummary {
  total: number;
  finished: number;
  /** 0–100, finished episodes only. */
  percent: number;
  /** Null when every episode has been heard. */
  next: CourseNextStep | null;
  allDone: boolean;
  /** True when nothing in the course has been played yet. */
  untouched: boolean;
}

/**
 * Summarises one course from its ordered episode keys.
 *
 * "Next" follows how people actually study a series: carry on with the newest
 * partly heard episode if it is newer than the last one finished; otherwise
 * the first unheard episode after the last finished one (wrapping to the top
 * for gaps left earlier); otherwise the first episode.
 */
export function summarizeCourse(
  keys: readonly string[],
  progress: Readonly<Record<string, EpisodeProgress>> = {},
  completed: Readonly<Record<string, number>> = {}
): CourseProgressSummary {
  const total = keys.length;
  const finishedFlags = keys.map((k) => isEpisodeFinished(completed[k], progress[k]));
  const finished = finishedFlags.filter(Boolean).length;
  const percent = total > 0 ? Math.round((finished / total) * 100) : 0;

  let resume: { index: number; at: number; position: number } | null = null;
  let lastDone: { index: number; at: number } | null = null;
  keys.forEach((key, index) => {
    const p = progress[key];
    const position = p ? resumeTimeFor(p) : 0;
    if (p && position > 0 && !finishedFlags[index] && (!resume || p.at > resume.at)) {
      resume = { index, at: p.at, position };
    }
    const done = completed[key];
    if (done && finishedFlags[index] && (!lastDone || done > lastDone.at)) {
      lastDone = { index, at: done };
    }
  });

  const untouched = !resume && !lastDone;
  const r = resume as { index: number; at: number; position: number } | null;
  const d = lastDone as { index: number; at: number } | null;

  let next: CourseNextStep | null = null;
  if (r && (!d || r.at >= d.at)) {
    next = { index: r.index, key: keys[r.index], position: r.position, reason: 'resume' };
  } else if (d) {
    const after = finishedFlags.findIndex((done, i) => i > d.index && !done);
    const any = after >= 0 ? after : finishedFlags.findIndex((done) => !done);
    if (any >= 0) {
      const p = progress[keys[any]];
      next = { index: any, key: keys[any], position: p ? resumeTimeFor(p) : 0, reason: 'next' };
    }
  } else if (total > 0) {
    next = { index: 0, key: keys[0], position: 0, reason: 'start' };
  }

  return {
    total,
    finished,
    percent,
    next,
    allDone: total > 0 && finished >= total,
    untouched
  };
}

/* ------------------------------------------------------------------ *
 * Discovered episode counts
 * ------------------------------------------------------------------ */

export interface CourseMeta {
  /** Episodes in the discovered audio list. */
  n: number;
  at: number;
}

export type CourseMetaMap = Record<string, CourseMeta>;

export function readCourseMeta(storage: SafeStorage | null = browserStorage()): CourseMetaMap {
  if (!storage) return {};
  try {
    const raw = storage.getItem(COURSE_META_KEY);
    if (!raw) return {};
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const out: CourseMetaMap = {};
    for (const [id, rec] of Object.entries(value as Record<string, unknown>)) {
      if (!/^\d+$/.test(id) || !rec || typeof rec !== 'object') continue;
      const n = Number((rec as { n?: unknown }).n);
      const at = Number((rec as { at?: unknown }).at);
      if (Number.isInteger(n) && n > 0 && n < 100000 && Number.isFinite(at)) out[id] = { n, at };
    }
    return out;
  } catch {
    return {};
  }
}

/** Records how many episodes a course has; a no-op when unchanged. */
export function recordCourseEpisodeCount(
  courseId: number,
  count: number,
  storage: SafeStorage | null = browserStorage(),
  now: number = Date.now()
): void {
  if (!storage || !Number.isFinite(courseId) || !(count > 0)) return;
  const map = readCourseMeta(storage);
  const key = String(Math.trunc(courseId));
  if (map[key]?.n === count) return;
  map[key] = { n: count, at: now };
  const kept = Object.entries(map)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, MAX_COURSE_META);
  try {
    storage.setItem(COURSE_META_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {}
}

/* ------------------------------------------------------------------ *
 * Courses in progress (home page)
 * ------------------------------------------------------------------ */

export interface CourseActivity {
  courseId: number;
  /** Newest activity in this course (resume point or finish). */
  at: number;
  /** Episodes heard to the end and not restarted since. */
  finished: number;
  /** Known episode count (discovered), or 0 when the course was never opened here. */
  knownTotal: number;
  /** What the 接續 button does. */
  resume:
    | { kind: 'position'; filename: string; position: number; duration: number }
    | { kind: 'after'; filename: string };
}

/**
 * Every course with listening activity, newest first.
 *
 * The resume action mirrors `summarizeCourse`, without the episode list: a
 * partly heard episode newer than the last finish resumes; otherwise the
 * course plays the episode after the last one finished.
 */
export function courseActivities(
  progress: ProgressMap,
  completed: CompletedMap,
  meta: CourseMetaMap = {}
): CourseActivity[] {
  const ids = new Set([...Object.keys(progress), ...Object.keys(completed)]);
  const out: CourseActivity[] = [];
  for (const id of ids) {
    const courseId = Number(id);
    if (!Number.isFinite(courseId)) continue;
    const episodes = progress[id] || {};
    const dones = completed[id] || {};

    let latest: { filename: string; p: EpisodeProgress; position: number } | null = null;
    for (const [filename, p] of Object.entries(episodes)) {
      const position = resumeTimeFor(p);
      if (position <= 0) continue;
      if (dones[filename] && isEpisodeFinished(dones[filename], p)) continue;
      if (!latest || p.at > latest.p.at) latest = { filename, p, position };
    }
    let lastDone: { filename: string; at: number } | null = null;
    let finished = 0;
    for (const [filename, at] of Object.entries(dones)) {
      if (!isEpisodeFinished(at, episodes[filename])) continue;
      finished += 1;
      if (!lastDone || at > lastDone.at) lastDone = { filename, at };
    }

    const l = latest as { filename: string; p: EpisodeProgress; position: number } | null;
    const d = lastDone as { filename: string; at: number } | null;
    if (!l && !d) continue;

    const resume: CourseActivity['resume'] =
      l && (!d || l.p.at >= d.at)
        ? { kind: 'position', filename: l.filename, position: l.position, duration: l.p.d }
        : { kind: 'after', filename: (d as { filename: string }).filename };

    out.push({
      courseId,
      at: Math.max(l?.p.at ?? 0, d?.at ?? 0),
      finished,
      knownTotal: meta[id]?.n ?? 0,
      resume
    });
  }
  return out.sort((a, b) => b.at - a.at);
}

let activitySnapshotKey: string | undefined;
let activitySnapshotValue: CourseActivity[] = [];
const EMPTY_ACTIVITIES: CourseActivity[] = [];

/** Memoised snapshot for `useSyncExternalStore` (same identity until storage changes). */
export function getCourseActivitiesSnapshot(): CourseActivity[] {
  const storage = browserStorage();
  let key = '';
  try {
    key = [PROGRESS_KEY, COMPLETED_KEY, COURSE_META_KEY]
      .map((k) => storage?.getItem(k) ?? '')
      .join('\u0000');
  } catch {
    key = '';
  }
  if (key === activitySnapshotKey) return activitySnapshotValue;
  activitySnapshotKey = key;
  activitySnapshotValue = courseActivities(
    readProgressMap(storage),
    readCompletedMap(storage),
    readCourseMeta(storage)
  );
  return activitySnapshotValue;
}

export function getCourseActivitiesServerSnapshot(): CourseActivity[] {
  return EMPTY_ACTIVITIES;
}

export const subscribeCourseActivities = subscribeProgress;

/** 「1:02:03」 / 「12:30」 for a position in seconds. */
export function formatClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  return `${m}:${s.toString().padStart(2, '0')}`;
}
