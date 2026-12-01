/**
 * The episode before or after `index` in a playlist, by index value (audit B7).
 * Works for filtered playlists, whose indices are not contiguous.
 */
export function neighbourTrack<T extends { index: number }>(
  list: readonly T[],
  index: number,
  direction: 1 | -1
): T | null {
  let best: T | null = null;
  for (const track of list) {
    if (direction === 1 ? track.index > index : track.index < index) {
      if (!best || (direction === 1 ? track.index < best.index : track.index > best.index)) best = track;
    }
  }
  return best;
}
