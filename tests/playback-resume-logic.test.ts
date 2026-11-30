/**
 * Playback and resume logic from the second UI review (v2.22.0).
 *
 *   1. ▶ on a restored episode (after a reload) resumes at the stored point.
 *   2. Auto-advance resets the resume hint to the new episode.
 *   3. The element's own play/pause/waiting/error events drive the UI state.
 *   4. Finished episodes are recorded, shown, and offered as "next" at home.
 *   5. The episode list can jump to the playing / last heard episode.
 *   6. Pressing the playing row pauses or resumes instead of reloading.
 */
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

import {
  COMPLETED_KEY,
  PROGRESS_KEY,
  MAX_COMPLETED_EPISODES,
  readCompletedMap,
  markEpisodeCompleted,
  mostRecentCompleted,
  isEpisodeFinished,
  getResumeSnapshot,
  getCourseCompletedSnapshot,
  type SafeStorage
} from '../src/lib/playbackStore';

const ROOT = path.resolve(__dirname, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf-8');
const stripComments = (code: string) =>
  code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

function withBrowserStorage(initial: Record<string, string>, fn: () => void): void {
  const data: Record<string, string> = { ...initial };
  const storage: SafeStorage = {
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => {
      data[k] = v;
    }
  };
  const g = globalThis as unknown as { window?: unknown };
  const previous = g.window;
  g.window = { localStorage: storage };
  try {
    fn();
  } finally {
    if (previous === undefined) delete g.window;
    else g.window = previous;
  }
}

test('finished episodes are stored per course and bounded', () => {
  let map = markEpisodeCompleted({}, 97, 'a.m4a', 10);
  map = markEpisodeCompleted(map, 97, 'b.m4a', 20);
  assert.deepStrictEqual(map, { '97': { 'a.m4a': 10, 'b.m4a': 20 } });

  let big = {};
  for (let i = 0; i < MAX_COMPLETED_EPISODES + 5; i++) big = markEpisodeCompleted(big, 1, `e${i}`, i + 1);
  const kept = Object.keys((big as Record<string, Record<string, number>>)['1']);
  assert.strictEqual(kept.length, MAX_COMPLETED_EPISODES);
  assert.ok(!kept.includes('e0'), 'the oldest entries are dropped first');
});

test('corrupt finished-episode storage is ignored', () => {
  const storage: SafeStorage = {
    getItem: () => JSON.stringify({ '3': { ok: 5, bad: 'x', neg: -1 }, notanid: { a: 1 } }),
    setItem: () => {}
  };
  assert.deepStrictEqual(readCompletedMap(storage), { '3': { ok: 5 } });
});

test('a replay after finishing shows progress again, not 已聽完', () => {
  assert.strictEqual(isEpisodeFinished(100, undefined), true);
  assert.strictEqual(isEpisodeFinished(undefined, { t: 300, d: 900, at: 50 }), false);
  // Started again later and stopped mid-way: show where it stopped.
  assert.strictEqual(isEpisodeFinished(100, { t: 300, d: 900, at: 200 }), false);
  // The last save before the end lands after the mark but has no resume point.
  assert.strictEqual(isEpisodeFinished(100, { t: 890, d: 900, at: 105 }), true);
});

test('mostRecentCompleted picks the newest finish across courses', () => {
  const latest = mostRecentCompleted({ '1': { old: 5 }, '2': { newer: 9 } });
  assert.deepStrictEqual(latest, { courseId: 2, filename: 'newer', at: 9 });
});

test('the home card offers the next episode after a finish', () => {
  withBrowserStorage(
    {
      [PROGRESS_KEY]: JSON.stringify({ '3': { 'old.mp3': { t: 300, d: 900, at: 10 } } }),
      [COMPLETED_KEY]: JSON.stringify({ '3': { 'ep12.mp3': 20 } })
    },
    () => {
      const snap = getResumeSnapshot();
      assert.ok(snap);
      assert.strictEqual(snap!.finished, true);
      assert.strictEqual(snap!.filename, 'ep12.mp3');
      assert.strictEqual(getResumeSnapshot(), snap, 'stable while storage is unchanged');
    }
  );
  withBrowserStorage(
    {
      [PROGRESS_KEY]: JSON.stringify({ '3': { 'ep13.mp3': { t: 300, d: 900, at: 30 } } }),
      [COMPLETED_KEY]: JSON.stringify({ '3': { 'ep12.mp3': 20 } })
    },
    () => {
      const snap = getResumeSnapshot();
      assert.strictEqual(snap!.finished, undefined, 'a newer resume point wins');
      assert.strictEqual(snap!.position, 300);
    }
  );
});

test('the per-course finished snapshot is stable', () => {
  withBrowserStorage({ [COMPLETED_KEY]: JSON.stringify({ '5': { x: 1 } }) }, () => {
    const a = getCourseCompletedSnapshot(5);
    assert.deepStrictEqual(a, { x: 1 });
    assert.strictEqual(getCourseCompletedSnapshot(5), a);
  });
});

test('AudioContext: restored episode resumes through playTrack at resumeAt', () => {
  const code = stripComments(read('src/context/AudioContext.tsx'));
  const start = code.slice(code.indexOf('const startPlayback'), code.indexOf('const togglePlay'));
  assert.match(start, /getAttribute\('src'\)/);
  assert.match(start, /playTrack\([\s\S]*resumeAt/);
  assert.match(code, /setActionHandler\('play',\s*\(\)\s*=>\s*\{\s*startPlayback\(\)/);
});

test('AudioContext: auto-advance sets the resume hint for the new episode', () => {
  const code = stripComments(read('src/context/AudioContext.tsx'));
  const ended = code.slice(code.indexOf('const handleEnded'), code.indexOf('const handlePlay'));
  assert.match(ended, /setResumeAt\(0\)/, 'repeat-one restarts from the top');
  assert.match(ended, /setResumeAt\(nextResume\)/);
  assert.match(ended, /recordCompletedIn\(/);
});

test('AudioContext: element events drive play/pause, buffering and errors', () => {
  const code = stripComments(read('src/context/AudioContext.tsx'));
  for (const ev of ['play', 'pause', 'waiting', 'playing', 'error']) {
    assert.match(code, new RegExp(`addEventListener\\('${ev}'`), ev);
  }
  assert.match(code, /setActionHandler\('seekbackward'/);
  assert.match(code, /setPositionState/);
});

test('Episode list: the playing row toggles and a jump button exists', () => {
  const detail = stripComments(read('src/components/CourseDetail.tsx'));
  assert.match(detail, /currentTrack\.filename === \(track\.displayName \|\| track\.filename\)\s*\)\s*\{\s*togglePlay\(\)/);
  const tab = stripComments(read('src/components/AudioTab.tsx'));
  assert.match(tab, /episode-jump-btn/);
  assert.match(tab, /已聽完/);
  assert.match(tab, /id=\{`episode-\$\{track\.index\}`\}/);
});
