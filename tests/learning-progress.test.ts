import test from 'node:test';
import assert from 'node:assert';

import {
  COMPLETED_KEY,
  FAVORITES_KEY,
  PROGRESS_KEY,
  type SafeStorage
} from '../src/lib/playbackStore';
import {
  BACKUP_APP_ID,
  buildBackup,
  mergeLearningData,
  mergeLearningValue,
  parseBackup,
  subscribeLearningDataReplaced
} from '../src/lib/learningBackup';
import {
  COURSE_META_KEY,
  courseActivities,
  readCourseMeta,
  recordCourseEpisodeCount,
  summarizeCourse
} from '../src/lib/courseProgress';
import { USAGE_EVENTS, isUsageEvent, taipeiDay } from '../src/lib/usageEvents';

/** A Storage double with the parts of the real API the backup code uses. */
function fakeStorage(initial: Record<string, string> = {}): Storage & SafeStorage {
  const data = new Map(Object.entries(initial));
  return {
    get length() {
      return data.size;
    },
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (k: string) => (data.has(k) ? (data.get(k) as string) : null),
    setItem: (k: string, v: string) => {
      data.set(k, String(v));
    },
    removeItem: (k: string) => {
      data.delete(k);
    },
    clear: () => data.clear()
  } as Storage & SafeStorage;
}

const KEYS = ['01.mp3', '02.mp3', '03.mp3', '04.mp3'];

test('summarizeCourse: untouched course starts at episode 1', () => {
  const s = summarizeCourse(KEYS);
  assert.equal(s.total, 4);
  assert.equal(s.finished, 0);
  assert.equal(s.untouched, true);
  assert.deepEqual(s.next, { index: 0, key: '01.mp3', position: 0, reason: 'start' });
});

test('summarizeCourse: a partly heard episode newer than the last finish resumes', () => {
  const s = summarizeCourse(
    KEYS,
    { '02.mp3': { t: 300, d: 3600, at: 2000 } },
    { '01.mp3': 1000 }
  );
  assert.equal(s.finished, 1);
  assert.equal(s.percent, 25);
  assert.deepEqual(s.next, { index: 1, key: '02.mp3', position: 300, reason: 'resume' });
});

test('summarizeCourse: after a finish, next is the first unheard episode after it', () => {
  const s = summarizeCourse(KEYS, {}, { '01.mp3': 1000, '02.mp3': 2000 });
  assert.equal(s.next?.index, 2);
  assert.equal(s.next?.reason, 'next');
});

test('summarizeCourse: gaps earlier in the course are picked up after the end', () => {
  const s = summarizeCourse(KEYS, {}, { '01.mp3': 1, '03.mp3': 2, '04.mp3': 3 });
  assert.equal(s.next?.index, 1);
});

test('summarizeCourse: every episode finished means allDone and no next', () => {
  const done = Object.fromEntries(KEYS.map((k, i) => [k, i + 1]));
  const s = summarizeCourse(KEYS, {}, done);
  assert.equal(s.allDone, true);
  assert.equal(s.next, null);
  assert.equal(s.percent, 100);
});

test('courseActivities ranks courses by newest activity and picks the resume action', () => {
  const list = courseActivities(
    { '7': { 'a.mp3': { t: 120, d: 3000, at: 500 } } },
    { '9': { 'x.mp3': 900 }, '7': { 'z.mp3': 100 } },
    { '9': { n: 12, at: 1 } }
  );
  assert.deepEqual(list.map((a) => a.courseId), [9, 7]);
  assert.deepEqual(list[0].resume, { kind: 'after', filename: 'x.mp3' });
  assert.equal(list[0].knownTotal, 12);
  assert.equal(list[1].resume.kind, 'position');
  assert.equal(list[1].finished, 1);
});

test('recordCourseEpisodeCount stores the discovered count and validates on read', () => {
  const storage = fakeStorage({ [COURSE_META_KEY]: '{"x":{"n":3,"at":1},"5":{"n":-1,"at":1}}' });
  assert.deepEqual(readCourseMeta(storage), {});
  recordCourseEpisodeCount(42, 969, storage, 10);
  assert.deepEqual(readCourseMeta(storage), { '42': { n: 969, at: 10 } });
});

test('progress merge keeps records from both sides and the newer one wins', () => {
  const local = JSON.stringify({ '1': { 'a.mp3': { t: 100, d: 900, at: 50 } } });
  const incoming = JSON.stringify({
    '1': { 'a.mp3': { t: 30, d: 900, at: 10 }, 'b.mp3': { t: 60, d: 900, at: 20 } },
    '2': { 'c.mp3': { t: 99, d: 0, at: 5 } }
  });
  const merged = JSON.parse(mergeLearningValue(PROGRESS_KEY, local, incoming) as string);
  assert.equal(merged['1']['a.mp3'].t, 100, 'an older backup does not roll progress back');
  assert.equal(merged['1']['b.mp3'].t, 60);
  assert.equal(merged['2']['c.mp3'].t, 99);
});

test('completed and favorites merge as unions', () => {
  const done = JSON.parse(
    mergeLearningValue(COMPLETED_KEY, '{"1":{"a":5}}', '{"1":{"a":9,"b":3},"2":{"c":1}}') as string
  );
  assert.deepEqual(done, { '1': { a: 9, b: 3 }, '2': { c: 1 } });
  const favs = JSON.parse(
    mergeLearningValue(
      FAVORITES_KEY,
      JSON.stringify([{ id: 1, name: 'A', at: 5 }]),
      JSON.stringify([{ id: 2, name: 'B', at: 9 }, { id: 1, name: 'A', at: 1 }])
    ) as string
  );
  assert.deepEqual(favs.map((f: { id: number }) => f.id), [2, 1]);
});

test('other keys are copied only when this device has none', () => {
  assert.equal(mergeLearningValue('fayun_theme', 'dark', 'light'), 'dark');
  assert.equal(mergeLearningValue('fayun_theme', null, 'light'), 'light');
});

test('backup round trip: export, parse, merge into another device', () => {
  const a = fakeStorage({
    [PROGRESS_KEY]: JSON.stringify({ '3': { 'e.mp3': { t: 200, d: 1000, at: 7 } } }),
    fayun_task_token: 'secret',
    unrelated: 'x'
  });
  const backup = buildBackup(new Date('2026-12-01T00:00:00Z'), a);
  assert.equal(backup.app, BACKUP_APP_ID);
  assert.ok(PROGRESS_KEY in backup.data);
  assert.ok(!('fayun_task_token' in backup.data), 'admin token is never exported');
  assert.ok(!('unrelated' in backup.data));

  const parsed = parseBackup(JSON.stringify(backup));
  assert.ok(parsed.ok);
  const b = fakeStorage();
  let notified = 0;
  const off = subscribeLearningDataReplaced(() => {
    notified += 1;
  });
  const changed = mergeLearningData(parsed.ok ? parsed.data : {}, b);
  off();
  assert.equal(changed, 1);
  assert.equal(notified, 1);
  assert.equal(JSON.parse(b.getItem(PROGRESS_KEY) as string)['3']['e.mp3'].t, 200);
});

test('parseBackup rejects foreign and damaged files', () => {
  assert.equal(parseBackup('not json').ok, false);
  assert.equal(parseBackup('{"app":"other","version":1,"data":{}}').ok, false);
  assert.equal(parseBackup(`{"app":"${BACKUP_APP_ID}","version":99,"data":{}}`).ok, false);
  const r = parseBackup(`{"app":"${BACKUP_APP_ID}","version":1,"data":{"fayun_x":"1","evil":"2","fayun_task_token":"t"}}`);
  assert.ok(r.ok);
  assert.deepEqual(r.ok && r.data, { fayun_x: '1' });
});

test('usage events: only known names, Taipei day', () => {
  assert.ok(isUsageEvent('visit'));
  assert.ok(!isUsageEvent('__proto__'));
  assert.ok(!isUsageEvent('drop table'));
  assert.ok(Object.keys(USAGE_EVENTS).length > 5);
  assert.equal(taipeiDay(Date.UTC(2026, 10, 30, 16, 30)), '2026-12-01');
});
