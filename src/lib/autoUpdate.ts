/**
 * Idle auto-update: an open tab picks up a new deploy by itself.
 *
 * Every build writes `public/version.json` ({ "version": "x.y.z" }, see
 * scripts/write-version.mjs). An open page compares it with the version it was
 * built with and, when they differ, reloads, but only while the reader is not
 * using the page:
 *
 *  - no keyboard, pointer, touch, wheel or scroll input for IDLE_MS,
 *  - no audio or video playing,
 *  - no dialog, sheet or popover open, no PDF on screen, no fullscreen,
 *  - no text field focused or holding text (an unsaved note, a search),
 *  - no text selected.
 *
 * Cost on the Cloudflare Free plan: `/version.json` is a static asset, which
 * Workers serves without running the Worker, so a check uses no Workers
 * request, no CPU time and no D1 read. A tab checks at most once per
 * CHECK_INTERVAL_MS and only while idle, so an always-open tab makes at most
 * 48 tiny (≈20-byte) requests a day.
 *
 * Reload loops: the target version and time of each automatic reload are kept
 * in sessionStorage. A tab reloads for the same target at most once per
 * RELOAD_LOOP_WINDOW_MS, so a stale cached page that still reports the old
 * version cannot reload over and over.
 *
 * The pure helpers below hold every decision; useAutoUpdate.ts wires them to
 * the DOM.
 */

/** No input for this long counts as idle. */
export const IDLE_MS = 10 * 60 * 1000;
/** At most one version check per tab in this window. */
export const CHECK_INTERVAL_MS = 30 * 60 * 1000;
/** How often the page looks at its own state (local only, no request). */
export const TICK_MS = 60 * 1000;
/** A tab reloads for the same target version at most once in this window. */
export const RELOAD_LOOP_WINDOW_MS = 6 * 60 * 60 * 1000;
/** A version check gives up after this long. */
export const FETCH_TIMEOUT_MS = 10 * 1000;

export const VERSION_URL = '/version.json';
export const RELOAD_RECORD_KEY = 'ui2:autoUpdateReload';

/** True when the page has been idle long enough and the last check is old enough. */
export function shouldCheck(now: number, lastInputAt: number, lastCheckAt: number): boolean {
  return now - lastInputAt >= IDLE_MS && now - lastCheckAt >= CHECK_INTERVAL_MS;
}

const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

/** Reads the version out of a version.json body; null for anything malformed. */
export function parseVersionFile(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const version = (body as { version?: unknown }).version;
  if (typeof version !== 'string') return null;
  const trimmed = version.trim();
  return VERSION_RE.test(trimmed) ? trimmed : null;
}

/**
 * True when the deployed version differs from the running one. "Differs", not
 * "is newer": a rollback should reach open tabs too.
 */
export function isNewVersion(current: string, remote: string | null): remote is string {
  return Boolean(remote) && remote !== current.trim();
}

export interface ReloadRecord {
  target: string;
  at: number;
}

export function parseReloadRecord(raw: string | null): ReloadRecord | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<ReloadRecord>;
    if (typeof value.target === 'string' && Number.isFinite(value.at)) {
      return { target: value.target, at: Number(value.at) };
    }
  } catch {
    // A broken record must not block updates forever.
  }
  return null;
}

/** False when this tab already reloaded for `target` recently (loop guard). */
export function reloadAllowed(record: ReloadRecord | null, target: string, now: number): boolean {
  if (!record || record.target !== target) return true;
  return now - record.at >= RELOAD_LOOP_WINDOW_MS || now < record.at;
}

/** What the page is doing right now, gathered by the hook. */
export interface ActivitySnapshot {
  /** The audio player (AudioContext) is playing. */
  audioPlaying: boolean;
  /** A video is playing (AudioContext flag). */
  videoPlaying: boolean;
  /** Any <audio>/<video> element in the page is playing. */
  mediaElementPlaying: boolean;
  /** A dialog, sheet or popover is open. */
  dialogOpen: boolean;
  /** A PDF is on screen. */
  pdfVisible: boolean;
  /** A text field is focused or holds text. */
  editing: boolean;
  /** Something is fullscreen. */
  fullscreen: boolean;
  /** The reader has text selected. */
  textSelected: boolean;
  /** The browser reports being offline. */
  offline: boolean;
}

/** Why the page must not reload now, or null when it may. */
export function busyReason(s: ActivitySnapshot): string | null {
  if (s.audioPlaying || s.videoPlaying || s.mediaElementPlaying) return 'media';
  if (s.dialogOpen) return 'dialog';
  if (s.pdfVisible) return 'pdf';
  if (s.editing) return 'editing';
  if (s.fullscreen) return 'fullscreen';
  if (s.textSelected) return 'selection';
  if (s.offline) return 'offline';
  return null;
}
