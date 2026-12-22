import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import type { CourseItem } from '@/types/course';
import { discoverAudioTracks } from '@/lib/useAudioTracks';
import { isListingFailure } from '@/lib/courseMedia';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf-8');

const course = { id: 1, name: '測試課程', audio_path: '/media/test/audio' } as unknown as CourseItem;

const listing = (files: string[]) =>
  new Response(JSON.stringify({ status: true, data: files }), { status: 200, headers: { 'content-type': 'application/json' } });

/* ------------------------------------------------------------------ *
 * useAudioTracks: a superseded run must never commit
 * ------------------------------------------------------------------ */

test('audio discovery — superseded runs are discarded', async (t) => {
  await t.test('a normal run returns the tracks', async () => {
    const res = await discoverAudioTracks(course, new AbortController().signal, (async () => listing(['02.mp3', '01.mp3', 'x.txt'])) as typeof fetch);
    assert.ok(res);
    assert.deepStrictEqual(res!.tracks.map((x) => x.filename), ['01.mp3', '02.mp3']);
    assert.strictEqual(res!.error, null);
    assert.match(res!.tracks[0].proxyUrl, /^\/api\/proxy\?path=/);
  });

  await t.test('aborting mid-flight yields null, not a "cannot connect" error', async () => {
    // Regression: the abort made every probe "fail", so the stale run set the
    // error banner and isLoading=false on top of the NEW course's load.
    const controller = new AbortController();
    const fetchImpl = ((_: unknown, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      })) as typeof fetch;
    const pending = discoverAudioTracks(course, controller.signal, fetchImpl);
    controller.abort();
    assert.strictEqual(await pending, null);
  });

  await t.test('a run that finishes after being superseded yields null, not stale tracks', async () => {
    const controller = new AbortController();
    const fetchImpl = (async () => {
      controller.abort(); // the reader switched course while this response was in flight
      return listing(['old-course.mp3']);
    }) as typeof fetch;
    assert.strictEqual(await discoverAudioTracks(course, controller.signal, fetchImpl), null);
  });

  await t.test('a genuine total failure still reports the error', async () => {
    const res = await discoverAudioTracks(course, new AbortController().signal, (async () => new Response('', { status: 502 })) as typeof fetch);
    assert.strictEqual(res?.error, '無法連線至音訊清單服務。');
  });

  await t.test('the hook ties ownership to a per-run AbortController', () => {
    const src = read('src/lib/useAudioTracks.ts');
    assert.doesNotMatch(src, /useRef\(/, 'a shared ref is reset by the next run and cannot tell runs apart');
    assert.match(src, /if \(!result \|\| controller\.signal\.aborted\) return;/);
  });
});

/* ------------------------------------------------------------------ *
 * Playback starts without a request in between (audit 2026-12-22, P3, B3)
 * ------------------------------------------------------------------ */

test('play and auto-advance set the source and call play() with nothing awaited', () => {
  const src = read('src/context/AudioContext.tsx');
  const start = src.indexOf('const playTrack = useCallback');
  const play = src.slice(start, src.indexOf('const startPlayback', start));
  const ended = src.slice(src.indexOf('const startEpisode ='), src.indexOf('const handlePlay ='));
  for (const [name, body] of [['playTrack', play], ['ended', ended]] as const) {
    assert.match(body, /\.play\(\)/, name);
    // Safari refuses a play() outside the tap, and a locked phone drops the
    // audio session between episodes.
    assert.doesNotMatch(body, /await |fetch|Promise\.all|setTimeout/, name);
  }
  assert.doesNotMatch(src + read('src/components/VideoPlayer.tsx'), /action=(?:status|preload)/);
});

test('list failures — an outage is an error, a missing folder is an answer', () => {
  for (const status of [500, 502, 503, 504, 429, 408]) assert.ok(isListingFailure(status), String(status));
  for (const status of [200, 400, 403, 404]) assert.ok(!isListingFailure(status), String(status));
  // Both hooks must feed HTTP failures into the state that starts the retry loop (B2).
  assert.match(read('src/lib/useVideoTracks.ts'), /isListingFailure\(res\.status\)[\s\S]{0,160}videoFailed = true/);
  assert.match(read('src/lib/usePdfTracks.ts'), /pdfFailed = results\.some\(\(res\) => res\.status === 'rejected'\)/);
});

test('the catalog fetch revalidates with the ETag instead of busting it', () => {
  const src = read('src/app/page.tsx');
  assert.match(src, /fetch\('\/api\/courses', \{\s*cache: 'no-cache'\s*\}\)/);
  assert.doesNotMatch(src, /fetch\(`\/api\/courses\?t=/);
});
