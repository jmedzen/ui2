import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { isAudioBarVisible, reservesAudioBarSpace } from '@/lib/audioBarVisibility';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

test('the audio bar hides while a video plays and returns when it stops', () => {
  assert.strictEqual(isAudioBarVisible(true, false), true);
  assert.strictEqual(isAudioBarVisible(true, true), false);
  assert.strictEqual(isAudioBarVisible(false, false), false);
  assert.strictEqual(isAudioBarVisible(false, true), false);
});

test('the layout gives back the bar space while a video plays', () => {
  assert.strictEqual(reservesAudioBarSpace(true, true, false), true);
  assert.strictEqual(reservesAudioBarSpace(true, true, true), false);
  assert.strictEqual(reservesAudioBarSpace(true, false, false), false);
  assert.strictEqual(reservesAudioBarSpace(false, true, false), false);
});

test('the audio context carries the video-playing flag', () => {
  const src = read('src/context/AudioContext.tsx');
  assert.match(src, /isVideoPlaying: boolean;/);
  assert.match(src, /setVideoPlaying: \(playing: boolean\) => void;/);
  assert.match(src, /isVideoPlaying,\s*\n\s*setVideoPlaying,/);
});

test('the video player reports play, pause, emptied, end and unmount', () => {
  const src = read('src/components/VideoPlayer.tsx');
  assert.match(src, /setVideoPlaying\(true\)/);
  assert.match(src, /onPause=\{\(\) => setVideoPlaying\(false\)\}/);
  assert.match(src, /onEmptied=\{\(\) => setVideoPlaying\(false\)\}/);
  assert.match(src, /onEnded=\{\(\) => \{\s*setVideoPlaying\(false\);/);
  assert.match(src, /useEffect\(\(\) => \(\) => setVideoPlaying\(false\), \[setVideoPlaying\]\)/);
});

test('audio and video never play together', () => {
  const src = read('src/components/VideoPlayer.tsx');
  // Starting the video pauses the audio...
  assert.match(src, /const handleVideoPlay = \(\) => \{[\s\S]*?if \(isAudioPlaying\) \{\s*toggleAudioPlay\(\);/);
  // ...and audio started meanwhile pauses the video.
  assert.match(src, /if \(isAudioPlaying && video && !video\.paused\) video\.pause\(\);/);
});

test('the bar, its floating button and the reserved space all follow the flag', () => {
  const bar = read('src/components/GlobalAudioPlayer.tsx');
  assert.match(bar, /if \(!currentTrack \|\| isVideoPlaying\) return null;/);
  // Space on a focused video is the video's own, not the audio's.
  assert.match(bar, /activeTag === 'video'/);
  const page = read('src/app/page.tsx');
  assert.match(page, /reservesAudioBarSpace\(Boolean\(currentTrack\), isExpanded, isVideoPlaying\)/);
});

test('the video download link keeps one line on a narrow phone', () => {
  const css = read('src/app/styles/components.css');
  assert.match(css, /\.video-header-actions \{[^}]*flex-wrap: wrap;/);
  assert.match(css, /\.download-btn \{[^}]*white-space: nowrap;/);
});
