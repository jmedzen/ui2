/**
 * When the bottom audio bar is shown.
 *
 * A playing lecture video takes over: the bar (and its minimized floating
 * button) is hidden so it does not cover the video or the episode list, and
 * the space the layout keeps for it is given back. It returns as soon as the
 * video is paused, ends, or the reader leaves the video tab.
 */
export function isAudioBarVisible(hasTrack: boolean, isVideoPlaying: boolean): boolean {
  return hasTrack && !isVideoPlaying;
}

/** Whether the page keeps room at the bottom for the expanded bar. */
export function reservesAudioBarSpace(hasTrack: boolean, isExpanded: boolean, isVideoPlaying: boolean): boolean {
  return isAudioBarVisible(hasTrack, isVideoPlaying) && isExpanded;
}
