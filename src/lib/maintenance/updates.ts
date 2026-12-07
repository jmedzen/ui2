import { isObject, type Json, type JsonObject } from './py';

/**
 * 「最近更新」: what each scan of fayun.org found that the catalog did not have
 * yet — a new course, more episodes in a course, or a video version of a
 * course that only had audio.
 *
 * fayun.org publishes no dates for its media (neither the course rows nor the
 * directory listings carry one), so the date shown is the day our scan first
 * saw the change.
 *
 * The list lives in the catalog header (`recent_updates`), which the scan
 * already rewrites and which /api/courses already serves from the edge cache:
 * the home page gets it with no extra request, no extra D1 read and no extra
 * D1 write (Free plan rule). It is kept short so the header stays a few KB.
 */

export const RECENT_UPDATES_MAX = 30;
export const RECENT_UPDATES_DAYS = 180;

export type CatalogUpdateKind = 'new' | 'episodes' | 'video';

export interface CatalogUpdate {
  /** Scan time, Asia/Taipei, `YYYY-MM-DD HH:MM:SS`. */
  at: string;
  kind: CatalogUpdateKind;
  course_id: number;
  name: string;
  category: string;
  topic: string;
  location: string;
  time: string;
  total: number;
  /** Episodes added (kind 'episodes'). */
  added?: number;
  audio: boolean;
  video: boolean;
  comment?: string;
}

const text = (v: Json | undefined): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
const count = (v: Json | undefined): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.trim()) : 0;
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
};
const present = (v: Json | undefined): boolean => typeof v === 'string' && v.trim() !== '';

/** Strips tags and entities from upstream's free-text `comment`, shortened. */
export function plainComment(raw: Json | undefined, max = 120): string {
  if (typeof raw !== 'string') return '';
  const plain = raw
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain;
}

function entryOf(course: JsonObject, at: string, kind: CatalogUpdateKind, added?: number): CatalogUpdate {
  const entry: CatalogUpdate = {
    at,
    kind,
    course_id: count(course.id),
    name: text(course.name),
    category: text(course.sub_menu_title) || text(course.main_menu_title),
    topic: text(course.topic_title),
    location: text(course.location),
    time: text(course.time),
    total: count(course.total_episodes),
    audio: present(course.audio_path),
    video: present(course.video_path)
  };
  if (added) entry.added = added;
  const comment = plainComment(course.comment);
  if (comment) entry.comment = comment;
  return entry;
}

/** Days between two `YYYY-MM-DD…` stamps (b − a), or NaN. */
function daysBetween(a: string, b: string): number {
  const ta = Date.parse(`${a.slice(0, 10)}T00:00:00Z`);
  const tb = Date.parse(`${b.slice(0, 10)}T00:00:00Z`);
  return (tb - ta) / 86_400_000;
}

function isUpdate(v: unknown): v is CatalogUpdate {
  return (
    isObject(v as Json) &&
    typeof (v as CatalogUpdate).at === 'string' &&
    typeof (v as CatalogUpdate).name === 'string' &&
    typeof (v as CatalogUpdate).course_id === 'number'
  );
}

/**
 * Compares the catalog before and after a scan and returns the new
 * `recent_updates` list: this scan's findings first, then the earlier ones,
 * at most RECENT_UPDATES_MAX entries and RECENT_UPDATES_DAYS days old.
 *
 * Nothing is recorded when the catalog was empty before (a first import is
 * not "new media"), or for a course the scan removed.
 */
export function collectRecentUpdates(
  before: JsonObject[],
  after: JsonObject[],
  at: string,
  previous: unknown
): CatalogUpdate[] {
  const found: CatalogUpdate[] = [];
  if (before.length > 0) {
    const old = new Map<string, JsonObject>();
    for (const c of before) old.set(`${text(c.id)}\u0000${text(c.name)}`, c);
    const oldIds = new Set(before.map((c) => text(c.id)));
    for (const course of after) {
      const prev = old.get(`${text(course.id)}\u0000${text(course.name)}`);
      if (!prev) {
        // A renamed course keeps its id: not new media.
        if (oldIds.has(text(course.id))) continue;
        found.push(entryOf(course, at, 'new'));
        continue;
      }
      const added = count(course.total_episodes) - count(prev.total_episodes);
      if (added > 0) found.push(entryOf(course, at, 'episodes', added));
      else if (present(course.video_path) && !present(prev.video_path)) found.push(entryOf(course, at, 'video'));
    }
  }

  const earlier = Array.isArray(previous) ? (previous as unknown[]).filter(isUpdate) : [];
  const current = new Map<string, JsonObject>();
  for (const c of after) current.set(`${text(c.id)}\u0000${text(c.name)}`, c);
  // A later finding for the same course and kind on the same day replaces the earlier one.
  const sameDay = new Set(found.map((u) => `${u.course_id}:${u.kind}:${u.at.slice(0, 10)}`));
  const kept = earlier.filter(
    (u) =>
      !sameDay.has(`${u.course_id}:${u.kind}:${u.at.slice(0, 10)}`) &&
      !(daysBetween(u.at, at) > RECENT_UPDATES_DAYS) &&
      !isStale(u, current.get(`${u.course_id}\u0000${u.name}`))
  );
  // Something already listed is not news again: a count or a video that came
  // and went (upstream and the repair pass disagreeing) would otherwise be
  // reported every time it comes back.
  const listed = new Set(kept.map(sameFinding));
  const fresh = found.filter((u) => !listed.has(sameFinding(u)));
  return [...fresh, ...kept].slice(0, RECENT_UPDATES_MAX);
}

/** Identity of a finding across scans: the course, the kind, and for episodes the new total. */
function sameFinding(u: CatalogUpdate): string {
  return `${u.course_id}:${u.kind}${u.kind === 'episodes' ? `:${u.total}` : ''}`;
}

/**
 * An episodes entry whose course now has fewer episodes than the entry claims
 * was undone (the repair pass recounted the audio files): it is dropped.
 */
function isStale(u: CatalogUpdate, course: JsonObject | undefined): boolean {
  return u.kind === 'episodes' && course !== undefined && count(course.total_episodes) < u.total;
}
