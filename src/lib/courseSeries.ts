/**
 * Course series: courses that are parts of one longer study, in order.
 *
 * 本地分 is catalogued as 48 courses (卷01…卷50), the 摩訶般若 chapters as one
 * course per 品, talks as 佛學座談一…五. Finishing one part used to stop
 * playback with nothing to suggest; with a series the course page and the
 * player can offer the next part, and show 「卷 12 / 48」.
 *
 * Series are derived from the catalog names, so a renamed or newly added
 * course joins its series without an admin step:
 *
 *  1. A trailing part number (卷01, 第七, 之三, 一, 上/中/下) groups courses of the
 *     same topic whose names are otherwise identical.
 *  2. In the sutra and treatise sections, chapters of the same text
 *     (摩訶般若波羅蜜經．舍利品第37) form one series ordered by chapter number.
 *
 * A group of one is not a series.
 */
import type { CourseItem } from '@/types/course';

const CN_DIGITS: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9
};

/** Parses 「12」「１２」「十二」「二十一」「一百零三」; NaN when not a number. */
export function parsePartNumber(text: string): number {
  const ascii = text.replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0));
  if (/^\d+$/.test(ascii)) return Number(ascii);
  if (!/^[零〇一二兩三四五六七八九十百]+$/.test(text)) return NaN;
  let total = 0;
  let current = 0;
  for (const ch of text) {
    if (ch === '百') {
      total += (current || 1) * 100;
      current = 0;
    } else if (ch === '十') {
      total += (current || 1) * 10;
      current = 0;
    } else {
      current = CN_DIGITS[ch];
    }
  }
  return total + current;
}

const NUM = '[0-9０-９]{1,3}|[零〇一二兩三四五六七八九十百]{1,4}';

/** 「…_卷01」「…第七」「…之三」「…座談五」「…第37上」 → base + order. */
const TRAILING_PART = new RegExp(`^(.*?)[\\s_．·・\\-]*(?:卷|第|之)?\\s*(${NUM})\\s*(?:卷|講|集|冊|篇|品)?\\s*(上|中|下)?$`);
/** Chapter number inside a sutra/treatise title (品第37, 卷二十一). */
const CHAPTER = new RegExp(`(?:第|卷)\\s*(${NUM})`);

interface SeriesCandidate {
  key: string;
  order: number;
  course: CourseItem;
}

function candidateFor(course: CourseItem): SeriesCandidate | null {
  const name = (course.name || '').trim();
  const topic = course.topic || '';
  const half = /上$/.test(name) ? 0.1 : /中$/.test(name) ? 0.2 : /下$/.test(name) ? 0.3 : 0;
  // Sutras and treatises: chapters of one text, by chapter number.
  if (course.main_menu === 'dharma') {
    const text = name.split(/[．·・_]/)[0];
    const c = CHAPTER.exec(name);
    if (text && c) {
      const n = parsePartNumber(c[1]);
      if (Number.isFinite(n)) return { key: `${topic}::${text}`, order: n + half, course };
    }
  }
  const m = TRAILING_PART.exec(name);
  if (m && m[1]) {
    const n = parsePartNumber(m[2]);
    if (Number.isFinite(n)) return { key: `${topic}::${m[1]}`, order: n + half, course };
  }
  return null;
}

export interface CourseSeries {
  key: string;
  /** Display title: the shared part of the names. */
  title: string;
  courses: CourseItem[];
}

export interface SeriesIndex {
  byCourse: Map<number, { series: CourseSeries; position: number }>;
  series: CourseSeries[];
}

/** Builds every series in the catalog (cheap: one pass, then sorts). */
export function buildSeriesIndex(courses: readonly CourseItem[]): SeriesIndex {
  const groups = new Map<string, SeriesCandidate[]>();
  for (const course of courses) {
    const cand = candidateFor(course);
    if (!cand) continue;
    const list = groups.get(cand.key);
    if (list) list.push(cand);
    else groups.set(cand.key, [cand]);
  }
  const byCourse = new Map<number, { series: CourseSeries; position: number }>();
  const all: CourseSeries[] = [];
  for (const [key, list] of groups) {
    // Distinct parts, so five copies of one chapter are not a "series".
    if (new Set(list.map((c) => c.order)).size < 2) continue;
    list.sort((a, b) => a.order - b.order || a.course.id - b.course.id);
    const rawTitle = key.split('::')[1] || '';
    const series: CourseSeries = {
      key,
      title: rawTitle.replace(/[\s_．·・\-]+$/, ''),
      courses: list.map((c) => c.course)
    };
    all.push(series);
    series.courses.forEach((course, position) => {
      if (!byCourse.has(course.id)) byCourse.set(course.id, { series, position });
    });
  }
  return { byCourse, series: all };
}

/** The course after this one in its series, or null at the end / outside a series. */
export function nextInSeries(index: SeriesIndex, courseId: number): CourseItem | null {
  const entry = index.byCourse.get(courseId);
  if (!entry) return null;
  return entry.series.courses[entry.position + 1] ?? null;
}
