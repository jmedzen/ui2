/**
 * Reader-chosen width of the desktop course sidebar.
 *
 * Only the desktop layout uses it: on phones the sidebar is a drawer whose
 * width the mobile CSS fixes, and the drag handle is hidden there.
 *
 * Pure helpers live here so they can be unit-tested without a DOM.
 */

export const SIDEBAR_WIDTH_KEY = 'fayun_sidebar_width_v1';
export const DEFAULT_SIDEBAR_WIDTH = 380;
export const MIN_SIDEBAR_WIDTH = 260;
export const MAX_SIDEBAR_WIDTH = 640;
/** The sidebar never takes more than this share of the window. */
export const MAX_SIDEBAR_VIEWPORT_SHARE = 0.6;
/** Arrow-key step; Shift+arrow moves three steps. */
export const SIDEBAR_KEY_STEP = 16;

/**
 * Clamps a width to the allowed range. When the window width is known, the
 * upper bound also shrinks to a share of it so the content pane stays usable.
 */
export function clampSidebarWidth(value: number, viewportWidth?: number): number {
  if (!Number.isFinite(value)) return DEFAULT_SIDEBAR_WIDTH;
  let max = MAX_SIDEBAR_WIDTH;
  if (viewportWidth && Number.isFinite(viewportWidth) && viewportWidth > 0) {
    max = Math.max(MIN_SIDEBAR_WIDTH, Math.min(max, Math.floor(viewportWidth * MAX_SIDEBAR_VIEWPORT_SHARE)));
  }
  return Math.round(Math.min(max, Math.max(MIN_SIDEBAR_WIDTH, value)));
}

/** Parses a stored value; anything unusable falls back to the default. */
export function parseSidebarWidth(raw: string): number {
  const n = Number(raw);
  if (!raw || !Number.isFinite(n)) return DEFAULT_SIDEBAR_WIDTH;
  return clampSidebarWidth(n);
}

/**
 * Keyboard handling for the separator. Returns the new width, or null when
 * the key is not one the handle reacts to.
 */
export function sidebarWidthForKey(
  key: string,
  shiftKey: boolean,
  current: number,
  viewportWidth?: number
): number | null {
  const step = SIDEBAR_KEY_STEP * (shiftKey ? 3 : 1);
  switch (key) {
    case 'ArrowLeft':
      return clampSidebarWidth(current - step, viewportWidth);
    case 'ArrowRight':
      return clampSidebarWidth(current + step, viewportWidth);
    case 'Home':
      return clampSidebarWidth(MIN_SIDEBAR_WIDTH, viewportWidth);
    case 'End':
      return clampSidebarWidth(MAX_SIDEBAR_WIDTH, viewportWidth);
    case 'Enter':
      return clampSidebarWidth(DEFAULT_SIDEBAR_WIDTH, viewportWidth);
    default:
      return null;
  }
}
