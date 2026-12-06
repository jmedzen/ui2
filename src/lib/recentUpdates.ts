import type { CatalogUpdate, CourseItem } from '@/types/course';

/**
 * Client side of 「最近更新」: reads the list the daily scan keeps in the
 * catalog header (see lib/maintenance/updates.ts) and turns each entry into a
 * date and a one-paragraph summary for the home page.
 */

export interface CatalogNews {
  /** Last scan time (`generated_at`, Asia/Taipei), or '' when unknown. */
  scannedAt: string;
  updates: CatalogUpdate[];
}

const KINDS = new Set(['new', 'episodes', 'video']);

function isUpdate(v: unknown): v is CatalogUpdate {
  if (!v || typeof v !== 'object') return false;
  const u = v as Record<string, unknown>;
  return (
    typeof u.at === 'string' &&
    typeof u.name === 'string' &&
    u.name.trim() !== '' &&
    typeof u.course_id === 'number' &&
    typeof u.kind === 'string' &&
    KINDS.has(u.kind)
  );
}

/** Validates the header fields at the boundary; anything malformed is dropped. */
export function parseCatalogNews(data: unknown): CatalogNews {
  const header = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  const scannedAt = typeof header.generated_at === 'string' ? header.generated_at : '';
  const updates = Array.isArray(header.recent_updates) ? header.recent_updates.filter(isUpdate) : [];
  return { scannedAt, updates };
}

export function sameCatalogNews(a: CatalogNews, b: CatalogNews): boolean {
  if (a.scannedAt !== b.scannedAt || a.updates.length !== b.updates.length) return false;
  return a.updates.every((u, i) => JSON.stringify(u) === JSON.stringify(b.updates[i]));
}

/** `2026-12-06 04:00:12` → `2026-12-06`. */
export function updateDate(at: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(at);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : at;
}

/** `2026-12-06 04:00:12` → `12/06 04:00`. */
export function scanLabel(at: string): string {
  const m = /^\d{4}-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(at);
  return m ? `${m[1]}/${m[2]} ${m[3]}:${m[4]}` : at;
}

export const KIND_LABEL: Record<CatalogUpdate['kind'], string> = {
  new: '新上架',
  episodes: '新增集數',
  video: '新增影音'
};

function yearText(time: string): string {
  if (!time) return '';
  return /年/.test(time) ? time : `${time} 年`;
}

/**
 * The live catalog row for an entry, when it is still the same course, so the
 * summary shows what the course has now (handouts are filled in by the repair
 * pass after the scan that found it).
 */
export function liveCourseFor(update: CatalogUpdate, courses: CourseItem[]): CourseItem | null {
  const row = courses.find((c) => c.id === update.course_id);
  if (row && row.name.trim() === update.name.trim()) return row;
  return courses.find((c) => c.name.trim() === update.name.trim()) ?? null;
}

/** One-paragraph summary: what changed, then where/when it was taught and what it contains. */
export function summarizeUpdate(update: CatalogUpdate, course: CourseItem | null): string {
  const total = course?.total_episodes || update.total;
  const hasAudio = course ? Boolean(course.audio_path) : update.audio;
  const hasVideo = course ? Boolean(course.video_path) : update.video;
  const pdfCount = course?.pdfs?.length ?? 0;

  const lead =
    update.kind === 'episodes'
      ? `新增 ${update.added ?? 0} 講，目前共 ${total} 講。`
      : update.kind === 'video'
        ? '新增影音版本，可直接觀看講記。'
        : '';

  const where = `${yearText(update.time)}${update.location ? `於${update.location}` : ''}`;
  const media = [hasAudio && '音訊', hasVideo && '影音', pdfCount > 0 && `${pdfCount} 份講義`].filter(Boolean).join('、');
  const facts = [
    where ? `${where}講述` : '',
    update.kind === 'new' && total > 0 ? `共 ${total} 講` : '',
    media ? `含${media}` : ''
  ]
    .filter(Boolean)
    .join('，');

  const comment = update.comment ? ` ${update.comment}` : '';
  return `${lead}${facts ? `${facts}。` : ''}${comment}`.trim();
}
