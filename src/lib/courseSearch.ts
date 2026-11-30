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
