import test from 'node:test';
import assert from 'node:assert';

import { buildSeriesIndex, nextInSeries, parsePartNumber } from '../src/lib/courseSeries';
import { numberInName, pdfIndexForEpisode } from '../src/lib/pdfEpisodeMatch';
import type { CourseItem } from '../src/types/course';
import db from '../src/data/courses_db.json';

function course(id: number, name: string, topic = 't', main = 'teaching'): CourseItem {
  return {
    id, name, topic, main_menu: main, main_menu_title: '', sub_menu: '', sub_menu_title: '',
    topic_title: '', location: '', time: '', total_episodes: 1, audio_path: null,
    video_path: null, lecture_path: null, poster_path: null, comment: null, pdfs: []
  };
}

test('parsePartNumber reads Arabic, full-width and Chinese numerals', () => {
  assert.equal(parsePartNumber('07'), 7);
  assert.equal(parsePartNumber('１２'), 12);
  assert.equal(parsePartNumber('十'), 10);
  assert.equal(parsePartNumber('二十一'), 21);
  assert.equal(parsePartNumber('一百零三'), 103);
  assert.ok(Number.isNaN(parsePartNumber('abc')));
});

test('series: trailing part numbers in one topic, ordered, singletons ignored', () => {
  const idx = buildSeriesIndex([
    course(1, '佛學座談三'),
    course(2, '佛學座談一'),
    course(3, '佛學座談二'),
    course(4, '另一場開示'),
    course(5, '佛學座談一', 'other-topic')
  ]);
  assert.equal(idx.series.length, 1);
  assert.deepEqual(idx.series[0].courses.map((c) => c.id), [2, 3, 1]);
  assert.equal(nextInSeries(idx, 2)?.id, 3);
  assert.equal(nextInSeries(idx, 1), null, 'the last part has no next');
  assert.equal(nextInSeries(idx, 4), null);
});

test('series: chapters of a sutra by chapter number, 上 before 下', () => {
  const idx = buildSeriesIndex([
    course(10, '摩訶般若波羅蜜經．舍利品第37下', 'b', 'dharma'),
    course(11, '摩訶般若波羅蜜經．集散品第9', 'b', 'dharma'),
    course(12, '摩訶般若波羅蜜經．舍利品第37上', 'b', 'dharma')
  ]);
  assert.deepEqual(idx.series[0].courses.map((c) => c.id), [11, 12, 10]);
  assert.equal(idx.series[0].title, '摩訶般若波羅蜜經');
});

test('series: the real catalog puts 本地分 卷01…卷50 in order', () => {
  const idx = buildSeriesIndex((db as { courses: CourseItem[] }).courses);
  const bendifen = idx.series.find((s) => s.courses.some((c) => c.name.includes('本地分_卷01')));
  assert.ok(bendifen, '本地分 is a series');
  const names = bendifen!.courses.map((c) => c.name);
  assert.ok(names.indexOf('瑜伽師地論．本地分_卷01') < names.indexOf('瑜伽師地論．本地分_卷02'));
  assert.ok(names.indexOf('瑜伽師地論．本地分_卷09') < names.indexOf('瑜伽師地論．本地分_卷10'));
});

test('numberInName: leading numbers and 第N講, not years', () => {
  assert.equal(numberInName('4. 尊者難陀為五百比丘尼說法.pdf'), 4);
  assert.equal(numberInName('012.mp3'), 12);
  assert.equal(numberInName('第十二講.mp3'), 12);
  assert.ok(Number.isNaN(numberInName('2002年開示.mp3')));
  assert.ok(Number.isNaN(numberInName('序.pdf')));
});

test('pdfIndexForEpisode: by number, then by position, else null', () => {
  const reversed = ['4. a.pdf', '3. a.pdf', '2. a.pdf', '1. a.pdf'];
  assert.equal(pdfIndexForEpisode(reversed, 0, '01.mp3', 4), 3);
  assert.equal(pdfIndexForEpisode(reversed, 2, 'x.mp3', 4), 1, 'unnumbered episode uses its position');
  assert.equal(pdfIndexForEpisode(reversed, 5, '06.mp3', 6), null, 'no handout 6');
  assert.equal(pdfIndexForEpisode(['甲.pdf', '乙.pdf'], 1, 'b.mp3', 2), 1, 'one per episode');
  assert.equal(pdfIndexForEpisode(['甲.pdf', '乙.pdf'], 1, 'b.mp3', 5), null, 'counts differ');
  assert.equal(pdfIndexForEpisode([], 0, '01.mp3', 1), null);
});
