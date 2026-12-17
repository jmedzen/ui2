/**
 * Admin panel and detail fixes from the second UI review, batch 3 (v2.24.0).
 */
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

import { workersCacheStats, type WorkersMediaCache } from '../src/lib/workersMediaCache';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf-8');

test('background polls do not grey out the admin buttons', () => {
  const modal = read('src/components/SettingsModal.tsx');
  assert.match(modal, /if \(!silent\) setIsFetchingLogs\(true\)/);
  assert.match(modal, /await fetchLogs\(\{ silent: true \}\);/);
  assert.match(modal, /onClick=\{\(\) => void fetchLogs\(\)\}/, 'the button must not pass its event as options');
});

test('the admin panel speaks Workers, not Docker', () => {
  const modal = read('src/components/SettingsModal.tsx');
  assert.doesNotMatch(modal, /\.\/data 掛載/);
  assert.doesNotMatch(modal, /'20 GB'/);
  assert.match(modal, /仍在背景執行/);
});

test('R2 cache usage is summed from the D1 index', async () => {
  const db = {
    prepare: (sql: string) => {
      assert.match(sql, /SUM\(size\)/);
      return { first: async () => ({ total: 1288490188, files: 42 }) };
    }
  };
  const cache = { bucket: {}, db, maxBytes: 2 * 1024 ** 3, maxFileBytes: 1 } as unknown as WorkersMediaCache;
  assert.deepStrictEqual(await workersCacheStats(cache), {
    currentBytes: 1288490188,
    maxBytes: 2 * 1024 ** 3,
    fileCount: 42,
    maxGb: 2
  });
});

test('course tabs follow the WAI tabs pattern', () => {
  const detail = read('src/components/CourseDetail.tsx');
  assert.match(detail, /onKeyDown=\{handleTabListKeyDown\}/);
  assert.match(detail, /aria-labelledby=\{`course-tab-\$\{primaryTab\}`\}/);
  assert.match(detail, /tabIndex=\{primaryTab === 'audio' \? 0 : -1\}/);
});

test('player details: seek on release, pause from the minimized button, media filters pressed', () => {
  const player = read('src/components/GlobalAudioPlayer.tsx');
  assert.match(player, /onChange=\{\(e\) => setDragTime\(parseFloat\(e\.target\.value\)\)\}/);
  assert.match(player, /onPointerUp=\{commitDrag\}/);
  assert.match(player, /player-floating-toggle-btn/);
  assert.match(read('src/components/TreeNav.tsx'), /aria-pressed=\{mediaFilter === 'audio'\}/);
});

test('handouts and videos remember where the reader was', () => {
  assert.match(read('src/components/PdfViewer.tsx'), /fayun_last_pdf_\$\{courseTitle\}/);
  const video = read('src/components/VideoPlayer.tsx');
  assert.match(video, /fayun_video_progress_v1/);
  assert.match(video, /onLoadedMetadata=/);
});
