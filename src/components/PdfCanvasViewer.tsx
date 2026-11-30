'use client';

import React, { useEffect, useRef, useState } from 'react';
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import { readPdfPage, readPdfView, savePdfPage, savePdfView, stepZoom, type PdfViewPrefs } from '@/lib/pdfReading';

interface PdfCanvasViewerProps {
  url: string;
  title: string;
}

/** Pages are rendered once they are within this distance of the viewport. */
const RENDER_MARGIN = '1500px 0px';
/** Cap on device pixel ratio: a 2x canvas is sharp enough and bounds iOS memory. */
const MAX_DPR = 2;

function PdfPage({
  doc,
  pageNumber,
  width,
  ratio
}: {
  doc: PDFDocumentProxy;
  pageNumber: number;
  width: number;
  ratio: number;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);
  /** This page's own height/width (pages can differ from page 1), kept across zoom changes. */
  const [measuredRatio, setMeasuredRatio] = useState<number | null>(null);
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
      const base = page.getViewport({ scale: 1 });
      const cssScale = width / base.width;
      const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
      const viewport = page.getViewport({ scale: cssScale * dpr });
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${Math.floor(base.height * cssScale)}px`;
      setMeasuredRatio(base.height / base.width);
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
  }, [visible, width, doc, pageNumber]);

  const height = Math.round(width * (measuredRatio ?? ratio));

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

/**
 * Renders every page of a PDF into canvases with pdf.js.
 *
 * Used where the browser's own viewer cannot be embedded: iOS/iPadOS WebKit
 * shows only page 1 of a PDF inside an <iframe>. Pages are drawn lazily, so a
 * long document stays responsive. The document is fetched through same-origin
 * `/api/proxy`, using HTTP range requests when the server offers them.
 * Mount with `key={url}` so switching documents starts from a clean state.
 */
export default function PdfCanvasViewer({ url, title }: PdfCanvasViewerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [error, setError] = useState('');
  const [width, setWidth] = useState(0);
  const [ratio, setRatio] = useState(Math.SQRT2);
  // Client-only component (the server renders the iframe path), so storage can be read here.
  const [view, setView] = useState<PdfViewPrefs>(() => readPdfView());
  const [page, setPage] = useState<number>(() => readPdfPage(url));
  /** Page to bring into view once the pages are laid out (restore, or after a zoom). */
  const scrollTargetRef = useRef<number | null>(page > 1 ? page : null);
  const pageRef = useRef(page);

  useEffect(() => {
    let cancelled = false;
    let loading: { destroy: () => Promise<void> } | undefined;
    let loaded: PDFDocumentProxy | undefined;

    (async () => {
      const pdfjs = await import('pdfjs-dist');
      pdfjs.GlobalWorkerOptions.workerSrc = new URL(
        'pdfjs-dist/build/pdf.worker.min.mjs',
        import.meta.url
      ).toString();
      const task = pdfjs.getDocument({ url });
      loading = task;
      const pdf = await task.promise;
      loaded = pdf;
      if (cancelled) return;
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
      void (loaded ? loaded.destroy() : loading?.destroy())?.catch?.(() => {});
    };
  }, [url]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    // The pane, not this element: zoomed pages make this element wider than the pane.
    const pane = el.parentElement ?? el;
    const measure = () => setWidth(Math.max(0, Math.floor(pane.clientWidth - 2)));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(pane);
    return () => observer.disconnect();
  }, []);

  const pageWidth = Math.round(width * view.zoom);

  // Bring the remembered (or pre-zoom) page into view once pages have sizes.
  useEffect(() => {
    const target = scrollTargetRef.current;
    const el = containerRef.current;
    if (!doc || !pageWidth || !target || !el) return;
    const pageEl = el.querySelector<HTMLElement>(`[data-page="${Math.min(target, doc.numPages)}"]`);
    const scroller = el.parentElement;
    if (!pageEl || !scroller) return;
    scrollTargetRef.current = null;
    scroller.scrollTop += pageEl.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 8;
  }, [doc, pageWidth]);

  // Track the page at the top of the view, and remember it for next time.
  useEffect(() => {
    const el = containerRef.current;
    const scroller = el?.parentElement;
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

  const updateView = (next: PdfViewPrefs) => {
    if (next.zoom !== view.zoom) scrollTargetRef.current = pageRef.current;
    setView(next);
    savePdfView(next);
  };

  return (
    <div
      ref={containerRef}
      className={`pdf-canvas-viewer ${view.zoom > 1 ? 'zoomed' : ''} ${view.invert ? 'inverted' : ''}`}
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
        <>
          <div className="pdf-canvas-toolbar">
            <span className="pdf-canvas-count">
              第 {Math.min(page, doc.numPages)} / {doc.numPages} 頁
            </span>
            <button
              type="button"
              className="pdf-btn-icon"
              onClick={() => updateView({ ...view, zoom: stepZoom(view.zoom, -1) })}
              disabled={view.zoom <= 0.75}
              aria-label="縮小"
            >
              －
            </button>
            <span className="pdf-canvas-zoom">{Math.round(view.zoom * 100)}%</span>
            <button
              type="button"
              className="pdf-btn-icon"
              onClick={() => updateView({ ...view, zoom: stepZoom(view.zoom, 1) })}
              disabled={view.zoom >= 2.5}
              aria-label="放大"
            >
              ＋
            </button>
            <button
              type="button"
              className={`pdf-btn-icon ${view.invert ? 'active' : ''}`}
              onClick={() => updateView({ ...view, invert: !view.invert })}
              aria-pressed={view.invert}
              title="深色頁面，夜間閱讀較不刺眼"
            >
              🌙 夜讀
            </button>
          </div>
          {Array.from({ length: doc.numPages }, (_, i) => (
            <PdfPage key={i + 1} doc={doc} pageNumber={i + 1} width={pageWidth} ratio={ratio} />
          ))}
        </>
      )}
    </div>
  );
}
