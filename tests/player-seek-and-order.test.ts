import test from 'node:test';
import assert from 'node:assert';

import { seekWhenReady } from '@/lib/pendingSeek';
import { neighbourTrack } from '@/lib/playlistOrder';

/** A media element stand-in: listeners, readyState, currentTime. */
function fakeMedia() {
  const listeners = new Set<() => void>();
  return {
    readyState: 0,
    currentTime: 0,
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
    fireMetadata() {
      this.readyState = 1;
      for (const fn of [...listeners]) fn();
    },
    listenerCount: () => listeners.size
  };
}

test('B1: a new episode does not inherit the previous episode\'s pending seek', () => {
  const media = fakeMedia();
  seekWhenReady(media as never, 1200); // episode A, resume at 20:00
  seekWhenReady(media as never, 0); // episode B picked before A's metadata
  media.fireMetadata();
  assert.strictEqual(media.currentTime, 0);
  assert.strictEqual(media.listenerCount(), 0);
});

test('B1: the latest seek wins and the listener is removed after use', () => {
  const media = fakeMedia();
  seekWhenReady(media as never, 1200);
  seekWhenReady(media as never, 300);
  media.fireMetadata();
  assert.strictEqual(media.currentTime, 300);
  assert.strictEqual(media.listenerCount(), 0);
});

test('B1: seeks at once when metadata is already there', () => {
  const media = fakeMedia();
  media.readyState = 1;
  let reported = -1;
  seekWhenReady(media as never, 42, (t) => (reported = t));
  assert.strictEqual(media.currentTime, 42);
  assert.strictEqual(reported, 42);
});

test('B7: next and previous follow index values in a filtered playlist', () => {
  const list = [{ index: 2 }, { index: 5 }, { index: 9 }];
  assert.deepStrictEqual(neighbourTrack(list, 5, 1), { index: 9 });
  assert.deepStrictEqual(neighbourTrack(list, 5, -1), { index: 2 });
  assert.strictEqual(neighbourTrack(list, 9, 1), null);
  assert.strictEqual(neighbourTrack(list, 2, -1), null);
});
