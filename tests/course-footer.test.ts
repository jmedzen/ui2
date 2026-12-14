import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

import {
  courseByline,
  mainCategories,
  mediaLabels,
  relatedCourses,
  topicCourseCount,
  topicDirOf,
  topicLabelOf,
  RELATED_COURSE_COUNT
} from '../src/lib/courseFooter';
import { buildSeriesIndex } from '../src/lib/courseSeries';
import type { CourseItem } from '../src/types/course';

const courses = (
  JSON.parse(fs.readFileSync(path.join(process.cwd(), 'src/data/courses_db.json'), 'utf-8')) as { courses: CourseItem[] }
).courses;
const byId = (id: number) => courses.find((c) => c.id === id) as CourseItem;

test('related courses: same 主題 first, never the course itself, capped', () => {
  const course = byId(53); // 維摩詰所說經, a 主題 with 12 courses
  const r = relatedCourses(courses, course);
  assert.strictEqual(r.courses.length, RELATED_COURSE_COUNT);
  assert.strictEqual(r.scope, 'topic');
  assert.strictEqual(r.sameTopic, RELATED_COURSE_COUNT);
  assert.ok(r.courses.every((c) => c.id !== course.id));
  assert.ok(r.courses.every((c) => (c.topic || '') === (course.topic || '') && c.sub_menu === course.sub_menu));
  assert.strictEqual(new Set(r.courses.map((c) => c.id)).size, r.courses.length);
});

test('related courses widen to 子分類 / 主分類 and skip excluded ids', () => {
  const course = byId(66); // 妙法蓮華經 series part, small 主題
  const series = buildSeriesIndex(courses).byCourse.get(66);
  assert.ok(series);
  const exclude = new Set(series.series.courses.map((c) => c.id));
  const r = relatedCourses(courses, course, exclude);
  assert.strictEqual(r.courses.length, RELATED_COURSE_COUNT);
  assert.ok(r.courses.every((c) => !exclude.has(c.id)));
  assert.ok(r.courses.every((c) => c.main_menu === course.main_menu));
  // Same-topic courses come before wider ones.
  const levels = r.courses.map((c) => ((c.topic || '') === (course.topic || '') && c.sub_menu === course.sub_menu ? 0 : 1));
  assert.deepStrictEqual(levels, [...levels].sort((a, b) => a - b));
  assert.notStrictEqual(r.scope, 'topic');
});

test('topic directory, label and count match the catalog', () => {
  const course = byId(53);
  assert.deepStrictEqual(topicDirOf(course), { main: course.main_menu, sub: course.sub_menu, topic: course.topic || '' });
  assert.strictEqual(topicLabelOf(course), course.topic_title);
  assert.strictEqual(topicCourseCount(courses, course), courses.filter((c) => c.main_menu === course.main_menu && c.sub_menu === course.sub_menu && (c.topic || '') === (course.topic || '')).length);
  const general = { ...course, topic: '', topic_title: '' };
  assert.strictEqual(topicLabelOf(general), `${course.sub_menu_title} · 通用主題`);
});

test('main categories cover every course once', () => {
  const cats = mainCategories(courses);
  assert.ok(cats.length >= 3);
  assert.strictEqual(cats.reduce((n, c) => n + c.count, 0), courses.filter((c) => c.main_menu).length);
  assert.strictEqual(new Set(cats.map((c) => c.key.main)).size, cats.length);
});

test('card byline and media labels', () => {
  const c = byId(53);
  assert.match(courseByline({ ...c, time: '1999', location: '法雲寺' }), /^1999 年 · 法雲寺$/);
  assert.strictEqual(courseByline({ ...c, time: '1996.09.09~09.19', location: '' }), '1996.09.09~09.19');
  assert.deepStrictEqual(mediaLabels({ ...c, audio_path: 'a', video_path: null, pdfs: [] }), ['音訊']);
});

test('course footer uses no server data (no fetch, no D1)', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'src/components/CourseFooter.tsx'), 'utf-8')
    + fs.readFileSync(path.join(process.cwd(), 'src/lib/courseFooter.ts'), 'utf-8');
  assert.ok(!/\bfetch\(|\/api\//.test(src), 'the footer must be built from data already in the browser');
  assert.ok(!/from '@\/lib\/site'/.test(src), 'client code must not import node:fs via lib/site');
});

test('related sites: the three sister sites, opened safely in a new tab', async () => {
  const { RELATED_SITES } = await import('../src/lib/relatedSites');
  assert.deepStrictEqual(
    RELATED_SITES.map((s) => [s.name, s.url]),
    [
      ['大覺精舍', 'https://www.mahabodhi.co'],
      ['大覺藏集', 'https://mbt.mahabodhi.co'],
      ['行動聽課', 'https://miuking.mahabodhi.co']
    ]
  );
  const src = fs.readFileSync(path.join(process.cwd(), 'src/components/SiteColophon.tsx'), 'utf-8');
  assert.match(src, /target="_blank" rel="noopener noreferrer"/);
  for (const file of ['src/components/CourseFooter.tsx', 'src/components/HomePortal.tsx']) {
    assert.match(fs.readFileSync(path.join(process.cwd(), file), 'utf-8'), /<SiteColophon/, `${file} shows the site footer`);
  }
});
