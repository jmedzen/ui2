import test from 'node:test';
import assert from 'node:assert';

import { LEARNING_PATHS, pathProgress, parseChosenPath, setChosenPath, LEARNING_PATH_KEY } from '../src/lib/learningPaths';
import { courseGuide, courseLevel } from '../src/lib/courseGuide';
import { mergeLearningValue } from '../src/lib/learningBackup';
import type { CourseActivity } from '../src/lib/courseProgress';
import type { CourseItem } from '../src/types/course';
import db from '../src/data/courses_db.json';

const catalog = (db as unknown as { courses: CourseItem[] }).courses;

function activity(courseId: number, finished: number, knownTotal: number): CourseActivity {
  return { courseId, at: 1, finished, knownTotal, resume: { kind: 'after', filename: 'x' } };
}

test('every path step exists in the catalog', () => {
  const ids = new Set(catalog.map((c) => c.id));
  for (const path of LEARNING_PATHS) {
    for (const id of path.steps) assert.ok(ids.has(id), `${path.id} step ${id} missing`);
  }
});

test('path progress marks done, started and the current step', () => {
  const path = LEARNING_PATHS[0];
  const [a, b] = path.steps;
  const p = pathProgress(path, catalog, [activity(a, 3, 3), activity(b, 1, 2)]);
  assert.equal(p.steps[0].state, 'done');
  assert.equal(p.steps[1].state, 'started');
  assert.equal(p.steps[2].state, 'todo');
  assert.equal(p.done, 1);
  assert.equal(p.current, 1);
  const all = pathProgress(path, catalog, path.steps.map((id) => activity(id, 999, 1)));
  assert.equal(all.current, -1);
});

test('missing courses are skipped, not shown', () => {
  const p = pathProgress({ id: 'x', title: 'x', summary: '', steps: [999999, LEARNING_PATHS[0].steps[0]] }, catalog, []);
  assert.equal(p.steps.length, 1);
});

test('chosen path is stored and merged newest-first', () => {
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  setChosenPath('sutra', storage, 100);
  assert.deepEqual(parseChosenPath(store.get(LEARNING_PATH_KEY) ?? null), { id: 'sutra', at: 100 });
  const older = JSON.stringify({ id: 'beginner', at: 50 });
  const newer = JSON.stringify({ id: '', at: 200 });
  assert.equal(mergeLearningValue(LEARNING_PATH_KEY, store.get(LEARNING_PATH_KEY)!, older), store.get(LEARNING_PATH_KEY));
  assert.equal(mergeLearningValue(LEARNING_PATH_KEY, store.get(LEARNING_PATH_KEY)!, newer), newer);
  assert.equal(parseChosenPath('nonsense'), null);
});

test('course level and guide', () => {
  const byId = new Map(catalog.map((c) => [c.id, c]));
  assert.equal(courseLevel(byId.get(97)!).level, '深入'); // 瑜伽師地論．本地分
  assert.equal(courseLevel(byId.get(64)!).level, '進階'); // 妙法蓮華經 245 集
  assert.equal(courseLevel(byId.get(43)!).level, '入門'); // 佛遺教經 12 集
  assert.equal(courseLevel(byId.get(243)!).level, '入門'); // 專題講座
  assert.match(courseGuide(byId.get(243)!).pathNote ?? '', /初學入門.*第 1 步/);
  assert.equal(courseGuide({ ...byId.get(243)!, comment: 'https://example.org/x' }).text, null);
  assert.equal(courseGuide({ ...byId.get(243)!, comment: '摘自1997年結夏安居開示' }).text, '摘自1997年結夏安居開示');
});
