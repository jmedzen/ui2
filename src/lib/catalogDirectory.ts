/**
 * Directory pages: one page per branch of the sidebar tree
 * (主分類 → 子分類 → 主題), listing every course inside it.
 *
 * Everything here works on the catalog the browser already holds, so opening
 * a directory page costs no D1 read and no extra Worker request (a cold load
 * of /dir/… is the same single request as `/`, see the rewrite in
 * next.config.ts).
 *
 * The URL uses the catalog's ASCII keys (`main_menu`, `sub_menu`, `topic`),
 * not the Chinese titles, so links stay short and stable when a title is
 * reworded upstream. A course with an empty topic sits under 通用主題, whose
 * key in the URL is `_`.
 */
import type { CourseItem } from '@/types/course';

export const DIR_PATH_PREFIX = '/dir';

/** Placeholder for the empty topic key in a URL. */
const EMPTY_TOPIC = '_';
/** Label the tree shows for a course without a topic. */
export const GENERAL_TOPIC_LABEL = '通用主題';

export type DirMediaFilter = 'all' | 'audio' | 'video' | 'pdf';

/** The same test the sidebar's 音訊 / 影音 / 講義 pills use. */
export function courseMatchesMedia(course: CourseItem, filter: DirMediaFilter): boolean {
  if (filter === 'audio') return Boolean(course.audio_path);
  if (filter === 'video') return Boolean(course.video_path);
  if (filter === 'pdf') return Boolean(course.pdfs && course.pdfs.length > 0);
  return true;
}

export interface DirKey {
  main: string;
  /** Absent for a 主分類 page. */
  sub?: string;
  /** Absent for 主分類 / 子分類 pages; `''` is 通用主題. */
  topic?: string;
}

const KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;

function topicLabelOf(course: CourseItem): string {
  return course.topic_title && course.topic_title.trim() !== '' ? course.topic_title : GENERAL_TOPIC_LABEL;
}

/** Canonical URL of a directory page. */
export function buildDirPath(key: DirKey): string {
  const parts = [DIR_PATH_PREFIX, encodeURIComponent(key.main)];
  if (key.sub !== undefined) {
    parts.push(encodeURIComponent(key.sub));
    if (key.topic !== undefined) parts.push(key.topic === '' ? EMPTY_TOPIC : encodeURIComponent(key.topic));
  }
  return parts.join('/');
}

/** Reads a directory key back from a pathname, or null for any other page. */
/**
 * Stands for a /dir/… address that does not parse (a mistyped or truncated
 * link). No catalog key is 「-」, so the page says 找不到這個目錄 instead of
 * quietly showing the home page (v3.0.7).
 */
export const MISSING_DIR: DirKey = { main: '-' };

/** parseDirPath, but a malformed /dir/… address gives MISSING_DIR, not null. */
export function dirFromPathname(pathname: string): DirKey | null {
  const parsed = parseDirPath(pathname);
  if (parsed) return parsed;
  const first = (pathname || '').split(/[?#]/)[0].split('/')[1];
  return first === DIR_PATH_PREFIX.slice(1) ? MISSING_DIR : null;
}

export function parseDirPath(pathname: string): DirKey | null {
  const path = (pathname || '').split(/[?#]/)[0].replace(/\/+$/, '');
  const segments = path.split('/').slice(1);
  if (segments[0] !== DIR_PATH_PREFIX.slice(1)) return null;
  const rest = segments.slice(1);
  if (rest.length < 1 || rest.length > 3) return null;
  let decoded: string[];
  try {
    decoded = rest.map((s) => decodeURIComponent(s));
  } catch {
    return null;
  }
  if (!decoded.every((s) => KEY_RE.test(s))) return null;
  const [main, sub, topic] = decoded;
  if (rest.length === 1) return { main };
  if (rest.length === 2) return { main, sub };
  return { main, sub, topic: topic === EMPTY_TOPIC ? '' : topic };
}

/** Whether a course belongs to the directory. */
export function courseInDir(course: CourseItem, key: DirKey): boolean {
  if (course.main_menu !== key.main) return false;
  if (key.sub !== undefined && course.sub_menu !== key.sub) return false;
  if (key.topic !== undefined && (course.topic || '') !== key.topic) return false;
  return true;
}

export function sameDir(a: DirKey | null, b: DirKey | null): boolean {
  if (!a || !b) return a === b;
  return a.main === b.main && a.sub === b.sub && a.topic === b.topic;
}

export interface DirCrumb {
  key: DirKey;
  label: string;
}

export interface DirGroup {
  /** The child directory (子分類 or 主題) these courses sit in. */
  key: DirKey;
  label: string;
  courses: CourseItem[];
}

export interface DirectoryListing {
  key: DirKey;
  title: string;
  /** 主分類 → … → this page, each one a link. */
  crumbs: DirCrumb[];
  courses: CourseItem[];
  /** Courses grouped by the next level down, in catalog order. */
  groups: DirGroup[];
  /** Courses with audio / video / handouts, and the total episode count. */
  counts: { audio: number; video: number; pdf: number; episodes: number };
}

/**
 * Everything a directory page shows, in one pass over the catalog.
 * Returns null when no course matches (stale or mistyped link).
 */
export function buildDirectoryListing(courses: CourseItem[], key: DirKey): DirectoryListing | null {
  const inDir: CourseItem[] = [];
  for (const c of courses) if (courseInDir(c, key)) inDir.push(c);
  if (inDir.length === 0) return null;

  const first = inDir[0];
  const crumbs: DirCrumb[] = [{ key: { main: key.main }, label: first.main_menu_title }];
  if (key.sub !== undefined) {
    crumbs.push({ key: { main: key.main, sub: key.sub }, label: first.sub_menu_title });
    if (key.topic !== undefined) {
      crumbs.push({ key: { ...key }, label: topicLabelOf(first) });
    }
  }

  // Group by the next level down: a 主分類 page groups by 子分類, a 子分類 page
  // by 主題. A 主題 page is already a single group.
  const groups: DirGroup[] = [];
  const byGroup = new Map<string, DirGroup>();
  for (const c of inDir) {
    let gKey: DirKey;
    let label: string;
    if (key.sub === undefined) {
      gKey = { main: c.main_menu, sub: c.sub_menu };
      label = c.sub_menu_title;
    } else {
      gKey = { main: c.main_menu, sub: c.sub_menu, topic: c.topic || '' };
      label = topicLabelOf(c);
    }
    const id = buildDirPath(gKey);
    let group = byGroup.get(id);
    if (!group) {
      group = { key: gKey, label, courses: [] };
      byGroup.set(id, group);
      groups.push(group);
    }
    group.courses.push(c);
  }

  const counts = { audio: 0, video: 0, pdf: 0, episodes: 0 };
  for (const c of inDir) {
    if (c.audio_path) counts.audio += 1;
    if (c.video_path) counts.video += 1;
    if (c.pdfs && c.pdfs.length > 0) counts.pdf += 1;
    counts.episodes += c.total_episodes || 0;
  }

  // 通用主題 alone says nothing about where it is; name its 子分類 too.
  const last = crumbs[crumbs.length - 1].label;
  const title = key.topic === '' && crumbs.length === 3 ? `${crumbs[1].label} · ${last}` : last;

  return {
    key,
    title,
    crumbs,
    courses: inDir,
    groups,
    counts
  };
}
