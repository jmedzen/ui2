import type { CourseItem } from '@/types/course';
import { foldForSearch } from './searchFold';

/**
 * Folded search text per course, cached by object identity: the catalog rows
 * are replaced (not mutated) on refresh, so a stale entry is never read.
 */
const haystackCache = new WeakMap<CourseItem, string>();
const nameCache = new WeakMap<CourseItem, string>();

function foldedName(course: CourseItem): string {
  let value = nameCache.get(course);
  if (value === undefined) {
    value = foldForSearch(course.name);
    nameCache.set(course, value);
  }
  return value;
}

function haystackFor(course: CourseItem): string {
  let value = haystackCache.get(course);
  if (value === undefined) {
    value = [
      course.name,
      course.main_menu_title,
      course.sub_menu_title,
      course.location,
      course.time,
      course.topic_title,
      course.comment || '',
      ...(course.pdfs || []).map((p) => p.filename)
    ]
      .map((field) => foldForSearch(String(field || '')))
      .join('\u0000');
    haystackCache.set(course, value);
  }
  return value;
}

/** Whitespace-separated terms, each folded (Simplified, no separators). */
function termsOf(query: string): string[] {
  return query
    .trim()
    .split(/\s+/)
    .map(foldForSearch)
    .filter(Boolean);
}

/**
 * Whether a course matches a free-text query.
 *
 * Shared by the sidebar tree and the home page search so both find the same
 * courses: every whitespace-separated term must appear in the course's name,
 * menu titles, place, date, topic, note or handout file names. Matching is
 * done on folded text, so 金刚经 finds 金剛經, 妙境 finds 玅境 and 雜阿含經尊者
 * finds 雜阿含經．尊者….
 */
export function courseMatchesQuery(course: CourseItem, query: string): boolean {
  const terms = termsOf(query);
  if (terms.length === 0) return true;
  const haystack = haystackFor(course);
  return terms.every((term) => haystack.includes(term));
}

/**
 * Orders matches so the course the reader most likely means comes first:
 * an exact title, then titles that start with the query, then titles that
 * contain it, then matches only in other fields. Ties keep catalog order.
 */
export function rankCourseMatches(courses: CourseItem[], query: string): CourseItem[] {
  const q = foldForSearch(query);
  if (!q) return courses;
  const score = (c: CourseItem) => {
    const name = foldedName(c);
    if (name === q) return 0;
    if (name.startsWith(q)) return 1;
    if (name.includes(q)) return 2;
    return 3;
  };
  return courses
    .map((course, i) => ({ course, i, s: score(course) }))
    .sort((a, b) => a.s - b.s || a.i - b.i)
    .map((entry) => entry.course);
}

/**
 * Near matches for a query that found nothing: titles sharing the most
 * two-character pieces of the query (金剛般若經 → 金剛般若波羅蜜經).
 */
export function suggestCourses(courses: CourseItem[], query: string, limit = 3): CourseItem[] {
  const q = foldForSearch(query);
  if (q.length < 2) return [];
  const grams = new Set<string>();
  for (let i = 0; i + 1 < q.length; i += 1) grams.add(q.slice(i, i + 2));
  const scored: { course: CourseItem; score: number; i: number }[] = [];
  courses.forEach((course, i) => {
    const name = foldedName(course);
    let score = 0;
    for (const g of grams) if (name.includes(g)) score += 1;
    if (score > 0) scored.push({ course, score, i });
  });
  const need = Math.max(1, Math.ceil(grams.size / 2));
  return scored
    .filter((s) => s.score >= need)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, limit)
    .map((s) => s.course);
}
