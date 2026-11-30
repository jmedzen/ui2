import test from 'node:test';
import assert from 'node:assert';

import {
  LISTEN_LOG_KEY,
  PLAY_COUNTS_KEY,
  addListenSeconds,
  incrementPlayCount,
  summarizeRhythm
} from '../src/lib/listeningStats';
import { pickDailySaying, sayingText } from '../src/lib/dailyPicks';
import { mergeLearningValue } from '../src/lib/learningBackup';
import type { CourseItem } from '../src/types/course';
import db from '../src/data/courses_db.json';

function memoryStorage() {
  const store = new Map<string, string>();
  return { store, getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
}

test('play counts add up per episode and merge by the larger count', () => {
  const s = memoryStorage();
  assert.equal(incrementPlayCount(3, '第1集', s), 1);
  assert.equal(incrementPlayCount(3, '第1集', s), 2);
  assert.equal(incrementPlayCount(4, '第1集', s), 1);
  const map = JSON.parse(s.store.get(PLAY_COUNTS_KEY)!);
  assert.deepEqual(map, { '3/第1集': 2, '4/第1集': 1 });
  const merged = JSON.parse(mergeLearningValue(PLAY_COUNTS_KEY, s.store.get(PLAY_COUNTS_KEY)!, JSON.stringify({ '3/第1集': 1, '5/x': 3 }))!);
  assert.deepEqual(merged, { '3/第1集': 2, '4/第1集': 1, '5/x': 3 });
});

test('listen log sums seconds per Taipei day and summarises the week', () => {
  const s = memoryStorage();
  const now = Date.UTC(2026, 10, 30, 4); // 12:00 in Taipei
  addListenSeconds(600, s, now);
  addListenSeconds(300, s, now);
  addListenSeconds(1200, s, now - 8 * 86400_000);
  const log = JSON.parse(s.store.get(LISTEN_LOG_KEY)!);
  assert.equal(log['2026-11-30'], 900);
  const r = summarizeRhythm(log, now);
  assert.equal(r.weekMinutes, 15);
  assert.equal(r.lastWeekMinutes, 20);
  assert.equal(r.activeDays, 2);
  assert.equal(r.days.length, 30);
  assert.equal(r.days[29].day, '2026-11-30');
  // Days older than the kept window are dropped.
  addListenSeconds(60, s, now + 200 * 86400_000);
  assert.equal(Object.keys(JSON.parse(s.store.get(LISTEN_LOG_KEY)!)).length, 1);
});

test('今日法語 is stable per day and comes from 法語珠璣', () => {
  const courses = (db as unknown as { courses: CourseItem[] }).courses;
  const a = pickDailySaying(courses, 20000);
  assert.ok(a);
  assert.equal(a.sub_menu_title, '法語珠璣');
  assert.equal(pickDailySaying(courses, 20000)?.id, a.id);
  assert.notEqual(pickDailySaying(courses, 20001)?.id, a.id);
  assert.equal(sayingText('不忘出離心、菩提願（音頻）'), '不忘出離心、菩提願');
  assert.equal(pickDailySaying([], 1), null);
});
