import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import {
  CHECK_INTERVAL_MS,
  IDLE_MS,
  RELOAD_LOOP_WINDOW_MS,
  VERSION_URL,
  busyReason,
  isNewVersion,
  parseReloadRecord,
  parseVersionFile,
  reloadAllowed,
  shouldCheck,
  type ActivitySnapshot
} from '@/lib/autoUpdate';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

const quiet: ActivitySnapshot = {
  audioPlaying: false,
  videoPlaying: false,
  mediaElementPlaying: false,
  dialogOpen: false,
  pdfVisible: false,
  editing: false,
  fullscreen: false,
  textSelected: false,
  offline: false
};

test('idle threshold and check interval are in the agreed range', () => {
  assert.ok(IDLE_MS >= 5 * 60 * 1000 && IDLE_MS <= 10 * 60 * 1000);
  assert.ok(CHECK_INTERVAL_MS >= IDLE_MS);
});

test('a check needs both idle time and an old enough last check', () => {
  const now = 10 * 60 * 60 * 1000;
  assert.strictEqual(shouldCheck(now, now - IDLE_MS, now - CHECK_INTERVAL_MS), true);
  assert.strictEqual(shouldCheck(now, now - IDLE_MS + 1, now - CHECK_INTERVAL_MS), false, 'recent input');
  assert.strictEqual(shouldCheck(now, now - IDLE_MS, now - CHECK_INTERVAL_MS + 1), false, 'checked recently');
});

test('version.json is parsed strictly', () => {
  assert.strictEqual(parseVersionFile({ version: '3.0.3' }), '3.0.3');
  assert.strictEqual(parseVersionFile({ version: ' 3.0.3 ' }), '3.0.3');
  assert.strictEqual(parseVersionFile({ version: '3.1.0-beta.1' }), '3.1.0-beta.1');
  for (const bad of [null, 'x', 3, {}, { version: 3 }, { version: '' }, { version: '<html>' }, { version: 'v3.0.3' }]) {
    assert.strictEqual(parseVersionFile(bad), null, JSON.stringify(bad));
  }
});

test('any different deployed version counts, including a rollback; missing never does', () => {
  assert.strictEqual(isNewVersion('3.0.2', '3.0.3'), true);
  assert.strictEqual(isNewVersion('3.0.3', '3.0.2'), true);
  assert.strictEqual(isNewVersion('3.0.3', '3.0.3'), false);
  assert.strictEqual(isNewVersion('3.0.3', null), false);
});

test('the loop guard allows one reload per target version per window', () => {
  const now = 1_000_000_000;
  assert.strictEqual(reloadAllowed(null, '3.0.3', now), true);
  assert.strictEqual(reloadAllowed({ target: '3.0.3', at: now - 1000 }, '3.0.3', now), false);
  assert.strictEqual(reloadAllowed({ target: '3.0.3', at: now - RELOAD_LOOP_WINDOW_MS }, '3.0.3', now), true);
  assert.strictEqual(reloadAllowed({ target: '3.0.3', at: now - 1000 }, '3.0.4', now), true);
  assert.strictEqual(reloadAllowed({ target: '3.0.3', at: now + 60_000 }, '3.0.3', now), true, 'clock moved back');
});

test('a broken reload record does not block updates', () => {
  assert.strictEqual(parseReloadRecord(null), null);
  assert.strictEqual(parseReloadRecord('{oops'), null);
  assert.strictEqual(parseReloadRecord('{"target":1,"at":2}'), null);
  assert.deepStrictEqual(parseReloadRecord('{"target":"3.0.3","at":5}'), { target: '3.0.3', at: 5 });
});

test('nothing reloads while the reader is using the page', () => {
  assert.strictEqual(busyReason(quiet), null);
  const cases: [keyof ActivitySnapshot, string][] = [
    ['audioPlaying', 'media'],
    ['videoPlaying', 'media'],
    ['mediaElementPlaying', 'media'],
    ['dialogOpen', 'dialog'],
    ['pdfVisible', 'pdf'],
    ['editing', 'editing'],
    ['fullscreen', 'fullscreen'],
    ['textSelected', 'selection'],
    ['offline', 'offline']
  ];
  for (const [key, reason] of cases) {
    assert.strictEqual(busyReason({ ...quiet, [key]: true }), reason, key);
  }
});

test('the hook watches input, visibility and the busy states, and guards the reload', () => {
  const src = read('src/lib/useAutoUpdate.ts');
  for (const ev of ['keydown', 'pointerdown', 'pointermove', 'touchstart', 'wheel', 'scroll', 'input']) {
    assert.match(src, new RegExp(`'${ev}'`), ev);
  }
  // A resting cursor gets synthetic moves on layout changes; only a new position counts.
  assert.match(src, /if \(at === lastPointer\) return;/);
  assert.match(src, /capture: true/, 'scroll does not bubble');
  assert.match(src, /visibilitychange/);
  assert.match(src, /\[role="dialog"\], \[aria-modal="true"\], dialog\[open\]/);
  assert.match(src, /\.pdf-canvas-scroll/);
  assert.match(src, /cache: 'no-store'/);
  assert.match(src, /sessionStorage\.setItem\(RELOAD_RECORD_KEY/);
  // The guard record is written before the reload, and a blocked sessionStorage means no reload.
  assert.ok(src.indexOf('sessionStorage.setItem(RELOAD_RECORD_KEY') < src.indexOf('window.location.reload()'));
  assert.match(src, /process\.env\.NODE_ENV !== 'production'/);
});

test('the page mounts the hook inside the audio provider with both playing flags', () => {
  const src = read('src/app/page.tsx');
  assert.match(src, /useAutoUpdate\(isPlaying, isVideoPlaying\)/);
});

test('playback progress is written on pagehide, which a reload fires', () => {
  const src = read('src/context/AudioContext.tsx');
  assert.match(src, /addEventListener\('pagehide', handleHide\)/);
});

test('every build writes public/version.json from package.json, and it is not committed', () => {
  const pkg = JSON.parse(read('package.json'));
  for (const script of ['build', 'cf:build', 'cf:preview', 'cf:deploy']) {
    assert.match(pkg.scripts[script], /^node scripts\/write-version\.mjs && /, script);
  }
  assert.match(read('.gitignore'), /^\/public\/version\.json$/m);
  assert.strictEqual(VERSION_URL, '/version.json');
});

test('write-version.mjs writes the package version', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ui2-version-'));
  fs.mkdirSync(path.join(tmp, 'scripts'));
  fs.mkdirSync(path.join(tmp, 'public'));
  fs.copyFileSync(path.join(process.cwd(), 'scripts/write-version.mjs'), path.join(tmp, 'scripts/write-version.mjs'));
  fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ version: '9.8.7' }));
  execFileSync(process.execPath, [path.join(tmp, 'scripts/write-version.mjs')], { stdio: 'ignore' });
  const body = JSON.parse(fs.readFileSync(path.join(tmp, 'public/version.json'), 'utf8'));
  assert.deepStrictEqual(body, { version: '9.8.7' });
  assert.strictEqual(parseVersionFile(body), '9.8.7');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('version.json stays a free static asset: the Worker does not run first, the service worker does not cache it', () => {
  const wrangler = read('wrangler.jsonc');
  assert.doesNotMatch(wrangler, /run_worker_first/);
  const sw = read('public/sw.js');
  // Only navigations and media files are intercepted; version.json is neither.
  assert.match(sw, /if \(!CACHEABLE_MEDIA\.test\(name\)\) return;/);
  assert.doesNotMatch(sw, /version\.json/);
});
