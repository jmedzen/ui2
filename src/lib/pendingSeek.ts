/**
 * Seeks a media element once it knows its timeline (audit B1).
 *
 * Seeking before metadata has loaded either throws or is discarded, so the
 * position is applied on `loadedmetadata`. Only ONE pending seek may exist per
 * element: the old helper left its listener attached when another episode was
 * loaded first, so tapping episode A (resume 20:00) and then episode B (from
 * the start) before A's metadata arrived made B jump to 20:00. Every call now
 * cancels the previous pending seek, including a call with no position.
 */

type SeekTarget = Pick<HTMLMediaElement, 'readyState' | 'currentTime' | 'addEventListener' | 'removeEventListener'>;

const pending = new WeakMap<SeekTarget, () => void>();

/** Drops a seek still waiting for metadata on this element. */
export function cancelPendingSeek(media: SeekTarget): void {
  const listener = pending.get(media);
  if (!listener) return;
  media.removeEventListener('loadedmetadata', listener);
  pending.delete(media);
}

export function seekWhenReady(media: SeekTarget, time: number, onSeek?: (t: number) => void): void {
  cancelPendingSeek(media);
  if (!(time > 0)) return;
  const seekOnce = () => {
    cancelPendingSeek(media);
    try {
      media.currentTime = time;
      onSeek?.(time);
    } catch {}
  };
  if (media.readyState >= 1) {
    seekOnce();
  } else {
    pending.set(media, seekOnce);
    media.addEventListener('loadedmetadata', seekOnce);
  }
}
