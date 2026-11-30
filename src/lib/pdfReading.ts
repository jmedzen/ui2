/**
 * Reading state for handouts drawn with pdf.js (learning audit item 12): the
 * last page read per document, and the zoom / dark-page choice.
 *
 * Pages are kept in `fayun_pdf_pages_v1` ({ [document]: { p, at } }), merged
 * newest-first with the other learning records; the view choice is a
 * preference on this device.
 */
import { browserStorage, type SafeStorage } from './playbackStore';

export const PDF_PAGES_KEY = 'fayun_pdf_pages_v1';
export const PDF_VIEW_KEY = 'fayun_pdf_view';
const MAX_DOCUMENTS = 500;

export const PDF_ZOOM_STEPS = [0.75, 1, 1.25, 1.5, 2, 2.5] as const;

export interface PdfViewPrefs {
  zoom: number;
  /** Light text on a dark page, for reading at night. */
  invert: boolean;
}

/** Document key: the path without the origin or query noise. */
export function pdfDocumentKey(url: string): string {
  return url.replace(/^https?:\/\/[^/]+/, '').slice(0, 300);
}

export function readPdfPage(url: string, storage: SafeStorage | null = browserStorage()): number {
  if (!storage) return 1;
  try {
    const map = JSON.parse(storage.getItem(PDF_PAGES_KEY) || '{}') as Record<string, { p?: unknown }>;
    const p = Number(map?.[pdfDocumentKey(url)]?.p);
    return Number.isInteger(p) && p > 0 ? p : 1;
  } catch {
    return 1;
  }
}

export function savePdfPage(
  url: string,
  page: number,
  storage: SafeStorage | null = browserStorage(),
  now: number = Date.now()
): void {
  if (!storage || !(page > 0)) return;
  let map: Record<string, { p: number; at: number }> = {};
  try {
    const parsed = JSON.parse(storage.getItem(PDF_PAGES_KEY) || '{}') as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) map = parsed as typeof map;
  } catch {}
  const key = pdfDocumentKey(url);
  if (map[key]?.p === page) return;
  map[key] = { p: Math.trunc(page), at: now };
  const kept = Object.entries(map)
    .filter(([, v]) => v && Number.isFinite(v.at))
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, MAX_DOCUMENTS);
  try {
    storage.setItem(PDF_PAGES_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {}
}

export function readPdfView(storage: SafeStorage | null = browserStorage()): PdfViewPrefs {
  const fallback: PdfViewPrefs = { zoom: 1, invert: false };
  if (!storage) return fallback;
  try {
    const v = JSON.parse(storage.getItem(PDF_VIEW_KEY) || '{}') as Partial<PdfViewPrefs>;
    const zoom = PDF_ZOOM_STEPS.includes(Number(v.zoom) as (typeof PDF_ZOOM_STEPS)[number]) ? Number(v.zoom) : 1;
    return { zoom, invert: v.invert === true };
  } catch {
    return fallback;
  }
}

export function savePdfView(prefs: PdfViewPrefs, storage: SafeStorage | null = browserStorage()): void {
  try {
    storage?.setItem(PDF_VIEW_KEY, JSON.stringify(prefs));
  } catch {}
}

export function stepZoom(zoom: number, direction: 1 | -1): number {
  const i = PDF_ZOOM_STEPS.findIndex((z) => z >= zoom);
  const at = i < 0 ? PDF_ZOOM_STEPS.length - 1 : i;
  const next = Math.min(PDF_ZOOM_STEPS.length - 1, Math.max(0, at + direction));
  return PDF_ZOOM_STEPS[next];
}
