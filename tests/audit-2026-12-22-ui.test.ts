import './helpers/isolated-media-cache';

import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { nestedAudioFiles } from '../src/lib/courseMedia';
import { isCoursePath } from '../src/lib/catalogUrl';
import { verifyAndHealCourse } from '../src/lib/maintenance/heal';
import type { FayunNet } from '../src/lib/maintenance/fayun';
import type { JsonObject } from '../src/lib/maintenance/py';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf-8');

const VOLUMES = {
  '卷02': { video: [], bilu: ['x.pdf'], audio: ['T2.m4a', 'T10.m4a', 'note.txt'] },
  '卷01': { audio: [{ name: 'T1.mp3' }] },
  '卷03': ['a.mp3'],
  '卷04': { mp3: ['b.mp3'] }
};

test('U6: a course in volumes is counted the way its page lists it', () => {
  const { tracks, volumes } = nestedAudioFiles(VOLUMES);
  assert.deepStrictEqual(volumes, ['卷01', '卷02', '卷03', '卷04']);
  assert.deepStrictEqual(
    tracks.map((t) => t.subPath),
    ['卷01/audio/T1.mp3', '卷02/audio/T2.m4a', '卷02/audio/T10.m4a', '卷03/a.mp3', '卷04/mp3/b.mp3']
  );
  assert.deepStrictEqual(nestedAudioFiles({ audio: ['2.mp3', '1.mp3'], bilu: [] }).tracks.map((t) => t.subPath), [
    'audio/1.mp3',
    'audio/2.mp3'
  ]);
});

test('U6: the nightly repair corrects the stored count of a course in volumes', async () => {
  const net = {
    list: async (src: string) => (src === '/media/釋論/本地分' ? VOLUMES : [])
  } as unknown as FayunNet;
  const course: JsonObject = { id: 97, name: '瑜伽師地論．本地分', audio_path: '/media/釋論/本地分', total_episodes: 3 };
  const [modified] = await verifyAndHealCourse(course, [], net);
  assert.ok(modified);
  assert.strictEqual(course.total_episodes, 5);
});

test('U7: a video list that failed shows no count', () => {
  assert.match(read('src/components/CourseDetail.tsx'), /videoError === null && \(\s*<span className="tab-count">/);
});

test('B4: unknown courses and pages say so', () => {
  for (const p of ['/course/99999', '/course/abc', '/course/']) assert.ok(isCoursePath(p), p);
  for (const p of ['/', '/courses', '/dir/a']) assert.ok(!isCoursePath(p), p);
  assert.match(read('src/app/page.tsx'), /找不到這部課程/);
  assert.match(read('src/components/NotFoundView.tsx'), /找不到這個頁面/);
});
