/**
 * Data for the course page footer (「繼續研讀」, 同類講記, 我的學習,
 * 最近更新, 經論分類).
 *
 * Everything is derived from the catalog the browser already holds and from
 * this device's own learning records, so the footer costs no D1 read, no
 * extra Worker request and no subrequest. Each helper is one pass over the
 * ~700-row catalog.
 */
import type { CourseItem } from '@/types/course';
import type { DirKey } from './catalogDirectory';
import { GENERAL_TOPIC_LABEL } from './catalogDirectory';

/** How many related courses the footer shows. */
export const RELATED_COURSE_COUNT = 6;

/** How far the related list had to widen to fill up. */
export type RelatedScope = 'topic' | 'sub' | 'main';

export interface RelatedCourses {
  courses: CourseItem[];
  /** The widest level the list had to reach to fill up. */
  scope: RelatedScope;
  /** How many of `courses` share the course's own 主題. */
  sameTopic: number;
}

function topicKey(c: CourseItem): string {
  return `${c.main_menu}\u0000${c.sub_menu}\u0000${c.topic || ''}`;
}

function subKey(c: CourseItem): string {
  return `${c.main_menu}\u0000${c.sub_menu}`;
}

/** Has something to listen to or watch (a bare entry is not worth recommending). */
function hasMedia(c: CourseItem): boolean {
  return Boolean(c.audio_path || c.video_path);
}

/**
 * Courses to read next, nearest first: the same 主題, then the same 子分類,
 * then the same 主分類. Within a level, courses closest to this one in
 * catalog order come first (the catalog keeps related lectures together), and
 * courses without any media go last.
 *
 * `exclude` holds ids the footer already offers elsewhere, e.g. the other
 * parts of this course's series, so 50 卷 of one series do not fill the list.
 */
export function relatedCourses(
  courses: readonly CourseItem[],
  current: CourseItem,
  exclude: ReadonlySet<number> = new Set(),
  limit: number = RELATED_COURSE_COUNT
): RelatedCourses {
  const here = courses.findIndex((c) => c.id === current.id);
  const tKey = topicKey(current);
  const sKey = subKey(current);

  type Ranked = { course: CourseItem; level: number; media: number; distance: number };
  const ranked: Ranked[] = [];
  courses.forEach((c, i) => {
    if (c.id === current.id || exclude.has(c.id)) return;
    if (c.main_menu !== current.main_menu) return;
    const level = topicKey(c) === tKey ? 0 : subKey(c) === sKey ? 1 : 2;
    ranked.push({
      course: c,
      level,
      media: hasMedia(c) ? 0 : 1,
      distance: here >= 0 ? Math.abs(i - here) : i
    });
  });
  ranked.sort((a, b) => a.level - b.level || a.media - b.media || a.distance - b.distance);

  const picked = ranked.slice(0, Math.max(0, limit));
  const widest = picked.reduce((m, r) => Math.max(m, r.level), 0);
  return {
    courses: picked.map((r) => r.course),
    scope: widest === 0 ? 'topic' : widest === 1 ? 'sub' : 'main',
    sameTopic: picked.filter((r) => r.level === 0).length
  };
}

/** The directory page of a course's own 主題 (what 「看全部」 opens). */
export function topicDirOf(course: CourseItem): DirKey {
  return { main: course.main_menu, sub: course.sub_menu, topic: course.topic || '' };
}

/** 「法華經」, or 「解經（經藏）· 通用主題」 when the course has no topic. */
export function topicLabelOf(course: CourseItem): string {
  const topic = (course.topic_title || '').trim();
  return topic ? topic : `${course.sub_menu_title} · ${GENERAL_TOPIC_LABEL}`;
}

/** How many courses share the course's 主題. */
export function topicCourseCount(courses: readonly CourseItem[], course: CourseItem): number {
  const key = topicKey(course);
  let n = 0;
  for (const c of courses) if (topicKey(c) === key) n += 1;
  return n;
}

export interface MainCategory {
  key: DirKey;
  title: string;
  count: number;
}

/** The 主分類 of the catalog, in catalog order, with how many courses each holds. */
export function mainCategories(courses: readonly CourseItem[]): MainCategory[] {
  const out: MainCategory[] = [];
  const byKey = new Map<string, MainCategory>();
  for (const c of courses) {
    if (!c.main_menu) continue;
    let entry = byKey.get(c.main_menu);
    if (!entry) {
      entry = { key: { main: c.main_menu }, title: c.main_menu_title || c.main_menu, count: 0 };
      byKey.set(c.main_menu, entry);
      out.push(entry);
    }
    entry.count += 1;
  }
  return out;
}

/** 「音訊 · 影音 · 講義」 for a course card. */
export function mediaLabels(course: CourseItem): string[] {
  const out: string[] = [];
  if (course.audio_path) out.push('音訊');
  if (course.video_path) out.push('影音');
  if (course.pdfs && course.pdfs.length > 0) out.push('講義');
  return out;
}

/** 「2008 年 · 法雲寺」 for a course card; empty parts are dropped. */
export function courseByline(course: CourseItem): string {
  const time = (course.time || '').trim();
  // Only bare years (「1999」「1993, 1994」「1986-1987」) get 「年」; dates stay as written.
  const year = /^\d{4}(\s*[,，\-~]\s*\d{4})*$/.test(time) ? `${time} 年` : time;
  return [year, (course.location || '').trim()].filter(Boolean).join(' · ');
}
