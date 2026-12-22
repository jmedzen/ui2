/**
 * Navigation and search from the second UI review, batch 2 (v2.23.0).
 */
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

import { rankCourseMatches } from '../src/lib/courseSearch';
import { DEFAULT_PLAYER_PREFS, REPEAT_LABELS, readPlayerPrefs } from '../src/lib/playbackStore';
import type { CourseItem } from '../src/types/course';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf-8');
const stripComments = (code: string) =>
  code
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');

const course = (id: number, name: string, extra: Partial<CourseItem> = {}) =>
  ({ id, name, ...extra }) as CourseItem;

test('home search ranks the exact and leading title matches first', () => {
  const list = [
    course(1, '讀誦瑜伽師地論心得', { comment: '' }),
    course(2, '開示', { comment: '瑜伽師地論' }),
    course(3, '瑜伽師地論．本地分'),
    course(4, '瑜伽師地論')
  ];
  assert.deepStrictEqual(
    rankCourseMatches(list, '瑜伽師地論').map((c) => c.id),
    [4, 3, 1, 2]
  );
});

test('the default repeat mode stops after the last episode', () => {
  assert.strictEqual(DEFAULT_PLAYER_PREFS.repeat, 'off');
  assert.strictEqual(readPlayerPrefs(null).repeat, 'off');
  assert.match(REPEAT_LABELS.off, /播完本課停止/);
  const player = stripComments(read('src/components/GlobalAudioPlayer.tsx'));
  assert.match(player, /repeatMode === 'all' \? 'repeat' : 'arrow-right'/, 'off and all use different icons');
});

test('/ always shows the home page; only the URL opens a course', () => {
  const page = stripComments(read('src/app/page.tsx'));
  assert.doesNotMatch(page, /fayun_last_selected_course_id/);
  assert.match(page, /if \(isCoursePath\(window\.location\.pathname\)\) setUnresolved\(fromUrl\);/);
  assert.match(page, /setFocusEpisode\(unresolved\.episode\)/, 'an /ep/<n> link shows that episode');
});

test('Back closes the drawer and the settings dialog first', () => {
  const page = stripComments(read('src/app/page.tsx'));
  assert.match(page, /useOverlayHistory\('drawer'/);
  assert.match(page, /useOverlayHistory\('settings'/);
  const hook = stripComments(read('src/lib/useOverlayHistory.ts'));
  assert.match(hook, /pushState\(\{ \.\.\.base, overlay: key \}/);
  assert.match(hook, /history\.back\(\)/);
});

test('opening a course scrolls to its title and focuses it', () => {
  const page = stripComments(read('src/app/page.tsx'));
  const open = page.slice(page.indexOf('const openCourse'), page.indexOf('const handleSelectCourse'));
  assert.match(open, /scrollTo\(\{ top: 0 \}\)/);
  assert.match(open, /getElementById\('course-title'\)\?\.focus/);
  assert.match(read('src/components/CourseDetail.tsx'), /id="course-title" tabIndex=\{-1\}/);
});

test('episode search also matches the episode number; the player copies an episode link', () => {
  const detail = stripComments(read('src/components/CourseDetail.tsx'));
  assert.match(detail, /t\.index \+ 1 === Number\(q\)/);
  const player = stripComments(read('src/components/GlobalAudioPlayer.tsx'));
  assert.match(player, /buildCoursePath\(currentTrack\.courseId, currentTrack\.index \+ 1\)/);
});

test('the continue card comes before the hero on the home page', () => {
  const home = read('src/components/HomePortal.tsx');
  assert.ok(home.indexOf('home-resume-card') > 0);
  assert.ok(home.indexOf('home-resume-card') < home.indexOf('home-hero-slim'));
});
