'use client';

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import {
  clampZoom,
  fitPageZoom,
  PDF_MAX_ZOOM,
  PDF_MIN_ZOOM,
  PDF_ZOOM_STEPS,
  readPdfPage,
  readPdfView,
  savePdfPage,
  savePdfView,
  stepZoom,
  type PdfFitMode,
  type PdfViewPrefs
} from '@/lib/pdfReading';

interface PdfCanvasViewerProps {
  url: string;
  title: string;
}

/** Pages are rendered once they are within this distance of the viewport. */
const RENDER_MARGIN = '1500px 0px';
/** Cap on device pixel ratio: a 2x canvas is sharp enough and bounds iOS memory. */
const MAX_DPR = 2;
/**
 * Bytes per HTTP range request. pdf.js asks for 64 KB at a time by default, and
 * every request is one Workers request against the Free plan's daily quota, so
 * a 10 MB handout could cost ~160 of them. 1 MB chunks keep it near 10.
 */
const RANGE_CHUNK_SIZE = 1 << 20;
/** Vertical padding of the page column, kept out of the 整頁 height. */
const PAGE_COLUMN_PADDING = 18;
/**
 * Cap on one canvas's backing store (audit M5). iOS WebKit refuses a canvas
 * above 16.7 M pixels (it renders blank) and kills a tab whose canvases add up
 * to a few hundred MB. An iPad at 2x zoom and DPR 2 asked for ~24 M pixels, so
 * the resolution now steps down past this bound: 8 M pixels is 32 MB per page,
 * still sharper than the screen at every zoom step.
 */
export const MAX_CANVAS_PIXELS = 8_000_000;

/** Render scale for a page, lowered so width × height stays within MAX_CANVAS_PIXELS. */
export function cappedRenderScale(baseWidth: number, baseHeight: number, cssScale: number, dpr: number): number {
  const wanted = cssScale * dpr;
  const pixels = baseWidth * wanted * baseHeight * wanted;
  if (!(pixels > MAX_CANVAS_PIXELS)) return wanted;
  return wanted * Math.sqrt(MAX_CANVAS_PIXELS / pixels);
}

function PdfPage({
  doc,
  pageNumber,
  width,
  ratio,
  rotation
}: {
  doc: PDFDocumentProxy;
  pageNumber: number;
  width: number;
  ratio: number;
  /** Extra clockwise rotation chosen by the reader (0, 90, 180, 270). */
  rotation: number;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);
  /** This page's own height/width (pages can differ from page 1), for the rotation it was measured at. */
  const [measured, setMeasured] = useState<{ rotation: number; ratio: number } | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) setVisible(entry.isIntersecting);
      },
      { rootMargin: RENDER_MARGIN }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Draw while near the viewport and release the bitmap when far away, so a
  // 393-page document never holds hundreds of canvases (iOS kills the tab).
  useEffect(() => {
    if (!visible || !width) return;
    let cancelled = false;
    let task: RenderTask | undefined;
    const canvas = canvasRef.current;

    (async () => {
      const page = await doc.getPage(pageNumber);
      if (cancelled || !canvas) return;
      const angle = (((page.rotate + rotation) % 360) + 360) % 360;
      const base = page.getViewport({ scale: 1, rotation: angle });
      const cssScale = width / base.width;
      const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
      const viewport = page.getViewport({
        scale: cappedRenderScale(base.width, base.height, cssScale, dpr),
        rotation: angle
      });
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${Math.floor(base.height * cssScale)}px`;
      setMeasured({ rotation, ratio: base.height / base.width });
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('canvas unavailable');
      task = page.render({ canvas, canvasContext: ctx, viewport });
      await task.promise;
      page.cleanup();
    })().catch((e: unknown) => {
      if ((e as { name?: string })?.name === 'RenderingCancelledException') return;
      if (!cancelled) setFailed(true);
    });

    return () => {
      cancelled = true;
      task?.cancel();
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
    };
  }, [visible, width, doc, pageNumber, rotation]);

  const height = Math.round(width * (measured && measured.rotation === rotation ? measured.ratio : ratio));

  return (
    <div
      ref={wrapRef}
      className="pdf-canvas-page"
      style={{ width, height }}
      data-page={pageNumber}
      aria-label={`第 ${pageNumber} 頁`}
    >
      {failed ? <span className="pdf-canvas-page-error">第 {pageNumber} 頁載入失敗</span> : <canvas ref={canvasRef} width={0} height={0} />}
    </div>
  );
}

/** Small line icons for the toolbar (emoji render unevenly across systems). */
function Icon({ name }: { name: 'prev' | 'next' | 'minus' | 'plus' | 'fitWidth' | 'fitPage' | 'rotate' | 'moon' | 'zoom' | 'close' }) {
  const paths: Record<typeof name, React.ReactNode> = {
    prev: <path d="M14.5 6 8.5 12l6 6" />,
    next: <path d="m9.5 6 6 6-6 6" />,
    minus: <path d="M6 12h12" />,
    plus: <path d="M6 12h12M12 6v12" />,
    fitWidth: (
      <>
        <rect x="5" y="4" width="14" height="16" rx="1.5" />
        <path d="M2 12h5M17 12h5M4 10l-2 2 2 2M20 10l2 2-2 2" />
      </>
    ),
    fitPage: (
      <>
        <rect x="6" y="3" width="12" height="18" rx="1.5" />
        <path d="M9 7h6M9 11h6M9 15h4" />
      </>
    ),
    rotate: (
      <>
        <path d="M20 11a8 8 0 1 0-2.3 5.7" />
        <path d="M20 4v7h-7" />
      </>
    ),
    moon: <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z" />,
    zoom: (
      <>
        <circle cx="11" cy="11" r="6.5" />
        <path d="m20 20-4.4-4.4M8.5 11h5M11 8.5v5" />
      </>
    ),
    close: <path d="M6 6l12 12M18 6 6 18" />
  };
  return (
    <svg
      className="pdf-tool-icon"
      viewBox="0 0 24 24"
      width="18"
      height="18"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[name]}
    </svg>
  );
}

/** Where to keep the content still across a zoom: a content fraction under a point of the pane. */
interface ZoomAnchor {
  fx: number;
  fy: number;
  ox: number;
  oy: number;
}

/**
 * Renders every page of a PDF into canvases with pdf.js, with its own reading
 * toolbar: page jump, zoom (buttons, menu, pinch, ⌘/Ctrl + wheel), 符合寬度,
 * 整頁, rotate and 夜讀.
 *
 * Used on every device: iOS/iPadOS WebKit shows only page 1 of a PDF inside an
 * <iframe>, and desktop Safari's embedded viewer has no visible controls.
 * Pages are drawn lazily, so a long document stays responsive. The document is
 * fetched through same-origin `/api/proxy`, using HTTP range requests when the
 * server offers them. Mount with `key={url}` so switching documents starts
 * from a clean state.
 */
export default function PdfCanvasViewer({ url, title }: PdfCanvasViewerProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [error, setError] = useState('');
  const [pane, setPane] = useState({ width: 0, height: 0 });
  const [ratio, setRatio] = useState(Math.SQRT2);
  // Client-only component (the server renders nothing for it), so storage can be read here.
  const [view, setView] = useState<PdfViewPrefs>(() => readPdfView());
  const [rotation, setRotation] = useState(0);
  const [page, setPage] = useState<number>(() => readPdfPage(url));
  /** Text in the page box while the reader is typing; null shows the current page. */
  const [pageDraft, setPageDraft] = useState<string | null>(null);
  /** Phones: zoom, fit, rotate and 夜讀 sit in a second row opened on demand. */
  const [moreTools, setMoreTools] = useState(false);
  /** Page to bring into view once the pages are laid out (restore, 整頁, or rotate). */
  const scrollTargetRef = useRef<number | null>(page > 1 ? page : null);
  const anchorRef = useRef<ZoomAnchor | null>(null);
  const pageRef = useRef(page);

  useEffect(() => {
    let cancelled = false;
    let loading: { destroy: () => Promise<void> } | undefined;

    (async () => {
      const pdfjs = await import('pdfjs-dist');
      pdfjs.GlobalWorkerOptions.workerSrc = new URL(
        'pdfjs-dist/build/pdf.worker.min.mjs',
        import.meta.url
      ).toString();
      // Unmounted while the module was loading: the cleanup below already ran
      // and saw no task, so starting one now would leak a document and its
      // worker (audit M8).
      if (cancelled) return;
      const task = pdfjs.getDocument({ url, rangeChunkSize: RANGE_CHUNK_SIZE });
      loading = task;
      const pdf = await task.promise;
      if (cancelled) {
        void task.destroy().catch(() => {});
        return;
      }
      const first = await pdf.getPage(1);
      const vp = first.getViewport({ scale: 1 });
      if (cancelled) return;
      setRatio(vp.height / vp.width);
      setDoc(pdf);
    })().catch((e: unknown) => {
      if (!cancelled) setError((e as Error)?.message || String(e));
    });

    return () => {
      cancelled = true;
      // pdf.js 6 tears a document down through its loading task.
      void loading?.destroy().catch(() => {});
    };
  }, [url]);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const measure = () =>
      setPane({
        width: Math.max(0, Math.floor(scroller.clientWidth - 2)),
        height: Math.max(0, Math.floor(scroller.clientHeight - PAGE_COLUMN_PADDING))
      });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, []);

  const pageRatio = rotation % 180 ? 1 / ratio : ratio;
  const zoom =
    view.fit === 'width' ? 1 : view.fit === 'page' ? fitPageZoom(pane.width, pane.height, pageRatio) : view.zoom;
  const pageWidth = Math.round(pane.width * zoom);
  const zoomRef = useRef(zoom);
  useEffect(() => {
    zoomRef.current = zoom;
  }, [zoom]);

  const scrollToPage = useCallback((target: number) => {
    const el = containerRef.current;
    const scroller = scrollRef.current;
    const pageEl = el?.querySelector<HTMLElement>(`[data-page="${target}"]`);
    if (!pageEl || !scroller) return false;
    scroller.scrollTop += pageEl.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 6;
    return true;
  }, []);

  // After a size change: keep the spot the reader was looking at (zoom), or
  // bring a page to the top (restore, 整頁, rotate). Before paint, so the
  // content never jumps.
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!doc || !pageWidth || !scroller) return;
    const target = scrollTargetRef.current;
    if (target) {
      if (scrollToPage(Math.min(target, doc.numPages))) scrollTargetRef.current = null;
      anchorRef.current = null;
      return;
    }
    const anchor = anchorRef.current;
    if (!anchor) return;
    anchorRef.current = null;
    scroller.scrollLeft = anchor.fx * scroller.scrollWidth - anchor.ox;
    scroller.scrollTop = anchor.fy * scroller.scrollHeight - anchor.oy;
  }, [doc, pageWidth, rotation, scrollToPage]);

  // Track the page at the top of the view, and remember it for next time.
  useEffect(() => {
    const el = containerRef.current;
    const scroller = scrollRef.current;
    if (!doc || !el || !scroller) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onScroll = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        const top = scroller.getBoundingClientRect().top + scroller.clientHeight / 3;
        const pages = el.querySelectorAll<HTMLElement>('[data-page]');
        let current = 1;
        for (const p of pages) {
          if (p.getBoundingClientRect().top <= top) current = Number(p.dataset.page) || current;
          else break;
        }
        if (current !== pageRef.current) {
          pageRef.current = current;
          setPage(current);
          savePdfPage(url, current);
        }
      }, 250);
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      scroller.removeEventListener('scroll', onScroll);
      if (timer) clearTimeout(timer);
    };
  }, [doc, url]);

  /** Remember what is under (clientX, clientY), or the pane's centre, before a zoom. */
  const captureAnchor = useCallback((clientX?: number, clientY?: number) => {
    const scroller = scrollRef.current;
    if (!scroller || !scroller.scrollWidth || !scroller.scrollHeight) return;
    const rect = scroller.getBoundingClientRect();
    const ox = clientX === undefined ? scroller.clientWidth / 2 : clientX - rect.left;
    const oy = clientY === undefined ? scroller.clientHeight / 2 : clientY - rect.top;
    anchorRef.current = {
      fx: (scroller.scrollLeft + ox) / scroller.scrollWidth,
      fy: (scroller.scrollTop + oy) / scroller.scrollHeight,
      ox,
      oy
    };
  }, []);

  const saveView = useCallback((next: PdfViewPrefs) => {
    setView(next);
    savePdfView(next);
  }, []);

  /** Set a zoom chosen by the reader (it leaves 符合寬度 / 整頁). */
  const applyZoom = useCallback(
    (next: number, clientX?: number, clientY?: number) => {
      const z = clampZoom(next);
      if (Math.abs(z - zoomRef.current) < 0.005) return;
      captureAnchor(clientX, clientY);
      setView((v) => {
        const updated: PdfViewPrefs = { ...v, zoom: z, fit: 'none' };
        savePdfView(updated);
        return updated;
      });
    },
    [captureAnchor]
  );

  const applyFit = (fit: PdfFitMode) => {
    if (fit === 'page') scrollTargetRef.current = pageRef.current;
    else captureAnchor();
    saveView({ ...view, fit, zoom: fit === 'width' ? 1 : zoom });
  };

  const rotate = () => {
    scrollTargetRef.current = pageRef.current;
    setRotation((r) => (r + 90) % 360);
  };

  const goToPage = (n: number) => {
    if (!doc) return;
    const target = Math.min(doc.numPages, Math.max(1, Math.round(n)));
    pageRef.current = target;
    setPage(target);
    savePdfPage(url, target);
    scrollToPage(target);
  };

  // Pinch (touch), trackpad pinch (Safari gesture events, or Ctrl/⌘ + wheel
  // elsewhere): scale the drawn pages with CSS while the fingers move, then
  // redraw once at the new size, so pages are not re-rendered on every frame.
  const applyZoomRef = useRef(applyZoom);
  useEffect(() => {
    applyZoomRef.current = applyZoom;
  }, [applyZoom]);
  useEffect(() => {
    const scroller = scrollRef.current;
    const content = containerRef.current;
    if (!doc || !scroller || !content) return;

    let preview: { start: number; scale: number; x: number; y: number } | null = null;
    let touchPinch: { d0: number } | null = null;
    let wheelTimer: ReturnType<typeof setTimeout> | null = null;

    const begin = (x: number, y: number) => {
      const rect = content.getBoundingClientRect();
      content.style.transformOrigin = `${x - rect.left}px ${y - rect.top}px`;
      preview = { start: zoomRef.current, scale: 1, x, y };
    };
    const show = (scale: number) => {
      if (!preview) return;
      const lo = PDF_MIN_ZOOM / preview.start;
      const hi = PDF_MAX_ZOOM / preview.start;
      preview.scale = Math.min(hi, Math.max(lo, scale));
      content.style.transform = `scale(${preview.scale})`;
    };
    const commit = () => {
      if (!preview) return;
      const { start, scale, x, y } = preview;
      preview = null;
      content.style.transform = '';
      content.style.transformOrigin = '';
      applyZoomRef.current(start * scale, x, y);
    };

    const distance = (t: TouchList) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 2) return;
      touchPinch = { d0: distance(e.touches) || 1 };
      begin((e.touches[0].clientX + e.touches[1].clientX) / 2, (e.touches[0].clientY + e.touches[1].clientY) / 2);
    };
    const onTouchMove = (e: TouchEvent) => {
      if (!touchPinch || e.touches.length !== 2) return;
      e.preventDefault();
      show(distance(e.touches) / touchPinch.d0);
    };
    const onTouchEnd = (e: TouchEvent) => {
      if (!touchPinch || e.touches.length >= 2) return;
      touchPinch = null;
      commit();
    };

    // Safari (macOS trackpad and iOS). On iOS the touch handlers above do the
    // work; these only stop Safari from zooming the whole page instead.
    type GestureLike = Event & { scale: number; clientX: number; clientY: number };
    const onGestureStart = (e: Event) => {
      e.preventDefault();
      if (touchPinch) return;
      const g = e as GestureLike;
      const rect = scroller.getBoundingClientRect();
      begin(g.clientX || rect.left + rect.width / 2, g.clientY || rect.top + rect.height / 2);
    };
    const onGestureChange = (e: Event) => {
      e.preventDefault();
      if (!touchPinch) show((e as GestureLike).scale);
    };
    const onGestureEnd = (e: Event) => {
      e.preventDefault();
      if (!touchPinch) commit();
    };

    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      if (!preview) begin(e.clientX, e.clientY);
      show((preview?.scale ?? 1) * Math.exp(-e.deltaY * 0.01));
      if (wheelTimer) clearTimeout(wheelTimer);
      wheelTimer = setTimeout(commit, 180);
    };

    scroller.addEventListener('touchstart', onTouchStart, { passive: true });
    scroller.addEventListener('touchmove', onTouchMove, { passive: false });
    scroller.addEventListener('touchend', onTouchEnd);
    scroller.addEventListener('touchcancel', onTouchEnd);
    scroller.addEventListener('gesturestart', onGestureStart);
    scroller.addEventListener('gesturechange', onGestureChange);
    scroller.addEventListener('gestureend', onGestureEnd);
    scroller.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      scroller.removeEventListener('touchstart', onTouchStart);
      scroller.removeEventListener('touchmove', onTouchMove);
      scroller.removeEventListener('touchend', onTouchEnd);
      scroller.removeEventListener('touchcancel', onTouchEnd);
      scroller.removeEventListener('gesturestart', onGestureStart);
      scroller.removeEventListener('gesturechange', onGestureChange);
      scroller.removeEventListener('gestureend', onGestureEnd);
      scroller.removeEventListener('wheel', onWheel);
      if (wheelTimer) clearTimeout(wheelTimer);
      content.style.transform = '';
    };
  }, [doc]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    const tag = (e.target as HTMLElement).tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || e.altKey) return;
    const scroller = scrollRef.current;
    const wide = !!scroller && scroller.scrollWidth > scroller.clientWidth + 1;
    if (e.key === '+' || e.key === '=') applyZoom(stepZoom(zoom, 1));
    else if (e.key === '-' || e.key === '_') applyZoom(stepZoom(zoom, -1));
    else if (e.key === '0' && !e.ctrlKey && !e.metaKey) applyFit('width');
    else if (e.key === 'ArrowLeft' && !wide) goToPage(page - 1);
    else if (e.key === 'ArrowRight' && !wide) goToPage(page + 1);
    else return;
    e.preventDefault();
  };

  const numPages = doc?.numPages ?? 0;
  const shownPage = Math.min(page, numPages || page);
  const zoomPercent = Math.round(zoom * 100);
  const zoomSelectValue = view.fit === 'none' ? String(clampZoom(zoom)) : view.fit;
  const onStep = PDF_ZOOM_STEPS.some((z) => Math.abs(z - zoom) < 0.005);

  return (
    <div className="pdf-canvas-shell" onKeyDown={onKeyDown}>
      {doc && (
        <div className={`pdf-canvas-toolbar ${moreTools ? 'more-open' : ''}`} role="toolbar" aria-label="講義閱讀工具">
          <div className="pdf-tool-group pdf-tool-pages" aria-label="頁碼">
            <button
              type="button"
              className="pdf-tool-btn"
              onClick={() => goToPage(shownPage - 1)}
              disabled={shownPage <= 1}
              aria-label="上一頁"
              title="上一頁（←）"
            >
              <Icon name="prev" />
            </button>
            <label className="pdf-page-jump">
              <span className="visually-hidden">跳到第幾頁</span>
              <input
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                enterKeyHint="go"
                className="pdf-page-input"
                value={pageDraft ?? String(shownPage)}
                onFocus={(e) => {
                  setPageDraft(String(shownPage));
                  e.target.select();
                }}
                onChange={(e) => setPageDraft(e.target.value.replace(/\D/g, '').slice(0, 5))}
                onBlur={() => {
                  if (pageDraft) goToPage(Number(pageDraft));
                  setPageDraft(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                  else if (e.key === 'Escape') {
                    setPageDraft(null);
                    requestAnimationFrame(() => (e.target as HTMLInputElement).blur());
                  }
                }}
                aria-label={`目前第 ${shownPage} 頁，共 ${numPages} 頁，輸入頁碼跳頁`}
              />
              <span className="pdf-page-total">/ {numPages}</span>
            </label>
            <button
              type="button"
              className="pdf-tool-btn"
              onClick={() => goToPage(shownPage + 1)}
              disabled={shownPage >= numPages}
              aria-label="下一頁"
              title="下一頁（→）"
            >
              <Icon name="next" />
            </button>
          </div>

          {/* Phones: one row of page controls; the rest opens as a second row. */}
          <button
            type="button"
            className={`pdf-tool-btn pdf-tool-more labeled ${moreTools ? 'active' : ''}`}
            onClick={() => setMoreTools((v) => !v)}
            aria-expanded={moreTools}
            aria-label={moreTools ? '收起縮放與版面工具' : '顯示縮放與版面工具'}
          >
            <Icon name={moreTools ? 'close' : 'zoom'} />
            <span className="pdf-tool-more-label">{moreTools ? '收起' : '縮放'}</span>
          </button>

          <div className="pdf-tool-group pdf-tool-zoom" aria-label="縮放">
            <button
              type="button"
              className="pdf-tool-btn"
              onClick={() => applyZoom(stepZoom(zoom, -1))}
              disabled={zoom <= PDF_MIN_ZOOM + 0.001}
              aria-label="縮小"
              title="縮小（−）"
            >
              <Icon name="minus" />
            </button>
            <select
              className="pdf-zoom-select"
              value={zoomSelectValue}
              onChange={(e) => {
                const v = e.target.value;
                if (v === 'width' || v === 'page') applyFit(v);
                else applyZoom(Number(v));
              }}
              aria-label={`縮放比例，目前 ${zoomPercent}%`}
              title="縮放比例"
            >
              <option value="width">{view.fit === 'width' ? `符合寬度（${zoomPercent}%）` : '符合寬度'}</option>
              <option value="page">{view.fit === 'page' ? `整頁（${zoomPercent}%）` : '整頁'}</option>
              {view.fit === 'none' && !onStep && <option value={String(clampZoom(zoom))}>{zoomPercent}%</option>}
              {PDF_ZOOM_STEPS.map((z) => (
                <option key={z} value={String(z)}>
                  {Math.round(z * 100)}%
                </option>
              ))}
            </select>
            <button
              type="button"
              className="pdf-tool-btn"
              onClick={() => applyZoom(stepZoom(zoom, 1))}
              disabled={zoom >= PDF_MAX_ZOOM - 0.001}
              aria-label="放大"
              title="放大（+）"
            >
              <Icon name="plus" />
            </button>
          </div>

          <div className="pdf-tool-group pdf-tool-fit" aria-label="版面">
            <button
              type="button"
              className={`pdf-tool-btn labeled ${view.fit === 'width' ? 'active' : ''}`}
              onClick={() => applyFit('width')}
              aria-pressed={view.fit === 'width'}
              title="符合寬度：頁面寬度貼齊視窗（0）"
            >
              <Icon name="fitWidth" />
              <span className="pdf-tool-label">符合寬度</span>
            </button>
            <button
              type="button"
              className={`pdf-tool-btn labeled ${view.fit === 'page' ? 'active' : ''}`}
              onClick={() => applyFit('page')}
              aria-pressed={view.fit === 'page'}
              title="整頁：一次看到完整一頁"
            >
              <Icon name="fitPage" />
              <span className="pdf-tool-label">整頁</span>
            </button>
          </div>

          <div className="pdf-tool-group pdf-tool-extra" aria-label="旋轉與夜讀">
            <button type="button" className="pdf-tool-btn" onClick={rotate} aria-label="順時針旋轉 90 度" title="旋轉 90°">
              <Icon name="rotate" />
            </button>
            <button
              type="button"
              className={`pdf-tool-btn ${view.invert ? 'active' : ''}`}
              onClick={() => saveView({ ...view, invert: !view.invert })}
              aria-pressed={view.invert}
              aria-label="夜讀"
              title="夜讀：深色頁面，夜間閱讀較不刺眼"
            >
              <Icon name="moon" />
            </button>
          </div>
        </div>
      )}
      <div ref={scrollRef} className="pdf-canvas-scroll" tabIndex={-1}>
        <div
          ref={containerRef}
          className={`pdf-canvas-viewer ${pageWidth > pane.width + 1 ? 'zoomed' : ''} ${view.invert ? 'inverted' : ''}`}
          aria-label={title}
        >
          {error ? (
            <div className="pdf-canvas-status">
              無法載入 PDF（{error}）。
              <a href={url} target="_blank" rel="noopener noreferrer" className="pdf-btn-primary">
                開啟 PDF
              </a>
            </div>
          ) : !doc ? (
            <div className="pdf-canvas-status">PDF 載入中…</div>
          ) : (
            Array.from({ length: doc.numPages }, (_, i) => (
              <PdfPage
                key={i + 1}
                doc={doc}
                pageNumber={i + 1}
                width={pageWidth}
                ratio={pageRatio}
                rotation={rotation}
              />
            ))
          )}
        </div>
      </div>
    </div>
  );
}
