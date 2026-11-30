/**
 * 學習路徑 (learning audit item 8): a few ordered course lists so a newcomer
 * facing 684 courses knows where to begin, and sees how far along they are.
 *
 * Steps name courses by catalog id (stable across syncs; the names repeat, e.g.
 * five 《金剛般若波羅蜜經》 courses). A step whose course is missing from the
 * catalog is skipped, so the paths never break if a course is removed.
 *
 * The default contents are an editorial first draft and should be reviewed by
 * the 法師; changing a path only means editing `LEARNING_PATHS`.
 */
import type { CourseItem } from '@/types/course';
import { browserStorage, type SafeStorage } from './playbackStore';
import type { CourseActivity } from './courseProgress';

export interface LearningPath {
  id: string;
  title: string;
  /** One line on who the path is for. */
  summary: string;
  /** Course ids, in study order. */
  steps: number[];
}

export const LEARNING_PATHS: readonly LearningPath[] = [
  {
    id: 'beginner',
    title: '🌱 初學入門',
    summary: '從「什麼是佛法」、歸依三寶與學佛次第開始，再讀幾部短經。',
    // 初機學佛的次第, 什麼是佛法, 歸依三寶, 略談學佛道次, 佛遺教經, 佛說八大人覺經, 般若波羅蜜多心經, 佛陀的啟示
    steps: [243, 250, 224, 263, 43, 44, 71, 199]
  },
  {
    id: 'sutra',
    title: '📖 經論深入',
    summary: '由金剛經、唯識入門，循序進入攝大乘論與瑜伽師地論。',
    // 金剛般若波羅蜜經(1994), 簡介唯識, 八識規矩頌, 瑜伽師地論概說, 如何學習攝大乘論, 攝大乘論, 瑜伽師地論．本地分
    steps: [258, 413, 110, 105, 108, 4, 97]
  },
  {
    id: 'meditation',
    title: '🪷 禪修止觀',
    summary: '從談靜坐、略談止觀，到四念住與修習止觀坐禪法要。',
    // 談靜坐, 略談止觀, 止觀大意, 六妙門, 四念住, 修習止觀坐禪法要, 菩提道次第略論．奢摩他章
    steps: [7, 17, 10, 20, 16, 8, 5]
  }
];

export const LEARNING_PATH_KEY = 'fayun_learning_path_v1';

export interface ChosenPath {
  id: string;
  at: number;
}

export interface PathStep {
  course: CourseItem;
  state: 'done' | 'started' | 'todo';
  finished: number;
  total: number;
}

export interface PathProgress {
  path: LearningPath;
  steps: PathStep[];
  done: number;
  /** Index of the first step not yet finished, or -1 when the path is complete. */
  current: number;
}

/** Each step's state, from the same activity list as 「我的學習」. */
export function pathProgress(
  path: LearningPath,
  courses: readonly CourseItem[],
  activities: readonly CourseActivity[]
): PathProgress {
  const byId = new Map(courses.map((c) => [c.id, c]));
  const activity = new Map(activities.map((a) => [a.courseId, a]));
  const steps: PathStep[] = [];
  for (const id of path.steps) {
    const course = byId.get(id);
    if (!course) continue;
    const a = activity.get(id);
    const total = a?.knownTotal || course.total_episodes || 0;
    const finished = a?.finished ?? 0;
    const state = a && total > 0 && finished >= total ? 'done' : a ? 'started' : 'todo';
    steps.push({ course, state, finished, total });
  }
  return {
    path,
    steps,
    done: steps.filter((s) => s.state === 'done').length,
    current: steps.findIndex((s) => s.state !== 'done')
  };
}

/* ------------------------------------------------------------------ *
 * The chosen path (kept with the learning records, so it is backed up and synced)
 * ------------------------------------------------------------------ */

const listeners = new Set<() => void>();
let snapshotRaw: string | null | undefined;
let snapshotValue: ChosenPath | null = null;

export function parseChosenPath(raw: string | null): ChosenPath | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<ChosenPath>;
    if (!value || typeof value.id !== 'string' || !Number.isFinite(value.at)) return null;
    // An empty id records "stopped following a path", newer than the choice it replaces.
    return { id: value.id, at: Number(value.at) };
  } catch {
    return null;
  }
}

export function getChosenPathSnapshot(): ChosenPath | null {
  let raw: string | null = null;
  try {
    raw = browserStorage()?.getItem(LEARNING_PATH_KEY) ?? null;
  } catch {
    raw = null;
  }
  if (raw !== snapshotRaw) {
    snapshotRaw = raw;
    snapshotValue = parseChosenPath(raw);
  }
  return snapshotValue;
}

export function getChosenPathServerSnapshot(): ChosenPath | null {
  return null;
}

export function subscribeChosenPath(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === LEARNING_PATH_KEY) listener();
  };
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage);
  };
}

export function notifyChosenPath(): void {
  listeners.forEach((l) => l());
}

/** Chooses a path, or stops following one with an empty id. */
export function setChosenPath(
  id: string,
  storage: SafeStorage | null = browserStorage(),
  now: number = Date.now()
): void {
  if (!storage) return;
  try {
    storage.setItem(LEARNING_PATH_KEY, JSON.stringify({ id, at: now }));
  } catch {}
  notifyChosenPath();
}

export function findPath(id: string | null | undefined): LearningPath | null {
  return LEARNING_PATHS.find((p) => p.id === id) ?? null;
}
