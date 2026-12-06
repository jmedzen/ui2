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

export const PDF_ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3] as const;
export const PDF_MIN_ZOOM = PDF_ZOOM_STEPS[0];
export const PDF_MAX_ZOOM = PDF_ZOOM_STEPS[PDF_ZOOM_STEPS.length - 1];

/**
 * How the page size follows the pane: 'width' fills the pane's width, 'page'
 * shows one whole page, 'none' keeps the reader's own zoom (buttons or pinch).
 */
export type PdfFitMode = 'width' | 'page' | 'none';

export interface PdfViewPrefs {
  /** Page width as a share of the pane's width (1 = fit width). */
  zoom: number;
  fit: PdfFitMode;
  /** Light text on a dark page, for reading at night. */
  invert: boolean;
}

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(PDF_MAX_ZOOM, Math.max(PDF_MIN_ZOOM, Math.round(zoom * 100) / 100));
}

/**
 * Zoom that shows one whole page: the page height (width × ratio) fits the
 * pane's height, never wider than the pane.
 */
export function fitPageZoom(paneWidth: number, paneHeight: number, ratio: number): number {
  if (!(paneWidth > 0) || !(paneHeight > 0) || !(ratio > 0)) return 1;
  return clampZoom(Math.floor(Math.min(1, paneHeight / (paneWidth * ratio)) * 100) / 100);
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
  const fallback: PdfViewPrefs = { zoom: 1, fit: 'width', invert: false };
  if (!storage) return fallback;
  try {
    const v = JSON.parse(storage.getItem(PDF_VIEW_KEY) || '{}') as Partial<PdfViewPrefs>;
    const raw = Number(v.zoom);
    const zoom = raw >= PDF_MIN_ZOOM && raw <= PDF_MAX_ZOOM ? clampZoom(raw) : 1;
    // Prefs saved before fit modes existed: 100% was "fit width".
    const fit: PdfFitMode =
      v.fit === 'width' || v.fit === 'page' || v.fit === 'none' ? v.fit : zoom === 1 ? 'width' : 'none';
    return { zoom: fit === 'width' ? 1 : zoom, fit, invert: v.invert === true };
  } catch {
    return fallback;
  }
}

export function savePdfView(prefs: PdfViewPrefs, storage: SafeStorage | null = browserStorage()): void {
  try {
    storage?.setItem(PDF_VIEW_KEY, JSON.stringify(prefs));
  } catch {}
}

/** Next zoom step up or down from any zoom (pinch can leave it between steps). */
export function stepZoom(zoom: number, direction: 1 | -1): number {
  const z = clampZoom(zoom);
  if (direction > 0) return PDF_ZOOM_STEPS.find((s) => s > z + 0.001) ?? PDF_MAX_ZOOM;
  return [...PDF_ZOOM_STEPS].reverse().find((s) => s < z - 0.001) ?? PDF_MIN_ZOOM;
}
