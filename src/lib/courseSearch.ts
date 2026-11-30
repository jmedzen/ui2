import type { CourseItem } from '@/types/course';

/**
 * Whether a course matches a free-text query.
 *
 * Shared by the sidebar tree and the home page search so both find the same
 * courses: every whitespace-separated term must appear in the course's name,
 * menu titles, place, date, topic, note or handout file names.
 */
export function courseMatchesQuery(course: CourseItem, query: string): boolean {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;
  const haystack = [
    course.name,
    course.main_menu_title,
    course.sub_menu_title,
    course.location,
    course.time,
    course.topic_title,
    course.comment || '',
    ...(course.pdfs || []).map((p) => p.filename)
  ]
    .map((value) => String(value || '').toLowerCase())
    .join('\u0000');
  return terms.every((term) => haystack.includes(term));
}

/**
 * Orders matches so the course the reader most likely means comes first:
 * an exact title, then titles that start with the query, then titles that
 * contain it, then matches only in other fields. Ties keep catalog order.
 */
export function rankCourseMatches(courses: CourseItem[], query: string): CourseItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return courses;
  const score = (c: CourseItem) => {
    const name = String(c.name || '').toLowerCase();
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
