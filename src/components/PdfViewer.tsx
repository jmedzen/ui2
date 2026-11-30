'use client';

import React, { useState, useEffect, useRef, useSyncExternalStore } from 'react';
import { PdfItem } from '@/types/course';
import { canInlinePdf } from '@/lib/inlinePdf';
import PdfCanvasViewer from './PdfCanvasViewer';

const subscribeNothing = () => () => {};

/** Browser capability; the server and first client render assume inline works. */
function readCanInline(): boolean {
  return canInlinePdf({
    userAgent: navigator.userAgent,
    platform: navigator.platform,
    maxTouchPoints: navigator.maxTouchPoints
  });
}

interface PdfViewerProps {
  pdfs: PdfItem[];
  courseTitle: string;
  /**
   * Handout that belongs to the episode being heard (null when none matches).
   * While 「跟著音檔」 is on, the viewer switches to it whenever it changes.
   */
  followIndex?: number | null;
  /** 1-based episode number shown next to the toggle. */
  followEpisode?: number | null;
}

/** Whether handouts follow the audio; on unless the reader turned it off. */
const FOLLOW_KEY = 'fayun_pdf_follow';

function readFollow(): boolean {
  try {
    return window.localStorage.getItem(FOLLOW_KEY) !== 'off';
  } catch {
    return true;
  }
}

export default function PdfViewer({ pdfs, courseTitle, followIndex = null, followEpisode = null }: PdfViewerProps) {
  const [selectedPdfIndex, setSelectedPdfIndex] = useState<number>(0);
  const [follow, setFollow] = useState<boolean>(true);
  useEffect(() => {
    const timer = setTimeout(() => setFollow(readFollow()), 0);
    return () => clearTimeout(timer);
  }, []);
  // Switch to the playing episode's handout when it changes (adjusting state
  // during render, as elsewhere in this app, so no frame shows the old one).
  const [followedIndex, setFollowedIndex] = useState<number | null>(null);
  if (follow && followIndex !== null && followIndex !== followedIndex && followIndex < pdfs.length) {
    setFollowedIndex(followIndex);
    setSelectedPdfIndex(followIndex);
  }
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  // iOS/iPadOS cannot show more than page 1 of a PDF inside an iframe.
  const inlineSupported = useSyncExternalStore(subscribeNothing, readCanInline, () => true);

  // Reset the selection when the course changes, but only *clamp* it when the
  // document list is refreshed in the background. Keying the reset on the
  // `pdfs` array identity reset it on every discovery refresh (the parent
  // replaces the array), flashing the first document while the user was
  // reading another.
  //
  // The last handout opened in each course is remembered (本地分 has 503, and
  // every visit used to start again at the first one).
  const storageKey = `fayun_last_pdf_${courseTitle}`;
  // Restored once the list for this course exists, so an empty first render
  // (still loading) can neither pick index 0 nor overwrite the stored one.
  const restoredForRef = useRef<string | null>(null);
  // The handout of the playing episode beats the remembered one on open.
  const followRef = useRef<number | null>(null);
  useEffect(() => {
    followRef.current = follow ? followIndex : null;
  }, [follow, followIndex]);
  useEffect(() => {
    if (pdfs.length === 0) return;
    if (restoredForRef.current !== courseTitle) {
      restoredForRef.current = courseTitle;
      let stored = 0;
      try {
        stored = parseInt(window.localStorage.getItem(storageKey) || '0', 10) || 0;
      } catch {}
      const followed = followRef.current;
      if (followed !== null && followed < pdfs.length) stored = followed;
      setSelectedPdfIndex(stored >= 0 && stored < pdfs.length ? stored : 0);
      return;
    }
    setSelectedPdfIndex((prev) => (prev < pdfs.length ? prev : 0));
  }, [courseTitle, pdfs.length, storageKey]);

  /**
   * A reader's choice, saved as it is made. Not saved from an effect: the
   * restore above and a save effect ran in the same commit, and a remount
   * while the list was loading then stored the pre-restore 0.
   */
  const choosePdf = (index: number) => {
    setSelectedPdfIndex(index);
    try {
      window.localStorage.setItem(storageKey, String(index));
    } catch {}
  };

  // Escape exits fullscreen mode. "Fullscreen" here is a CSS class (not the
  // Fullscreen API), so the browser's own Escape handling does not apply and
  // without this the only way out was the toolbar button.
  useEffect(() => {
    if (!isFullscreen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsFullscreen(false);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isFullscreen]);

  if (!pdfs || pdfs.length === 0) {
    return (
      <div className="pdf-empty-card">
        <span className="empty-icon">📖</span>
        <p>此課程目前無提供 PDF 講義/筆記檔案。</p>
      </div>
    );
  }

  const activePdf = pdfs[selectedPdfIndex] || pdfs[0];
  const proxyUrl = `/api/proxy?url=${encodeURIComponent(activePdf.url)}`;

  return (
    <div className={`pdf-viewer-card ${isFullscreen ? 'fullscreen-mode' : ''}`}>
      <div className="pdf-header-bar">
        <div className="pdf-selector">
          <span className="pdf-label">📄 講義筆記：</span>
          <select
            value={selectedPdfIndex}
            onChange={(e) => choosePdf(Number(e.target.value))}
            className="pdf-dropdown"
          >
            {pdfs.map((pdf, i) => (
              <option key={i} value={i}>
                {pdf.filename || `講義筆記 ${pdf.num || i + 1}`}
              </option>
            ))}
          </select>
          <span className="pdf-count">({pdfs.length} 份文件)</span>
          {followIndex !== null && (
            <label className="pdf-follow-toggle" title="播放其他集時，自動切換到那一集的講義">
              <input
                type="checkbox"
                checked={follow}
                onChange={(e) => {
                  const on = e.target.checked;
                  setFollow(on);
                  try {
                    window.localStorage.setItem(FOLLOW_KEY, on ? 'on' : 'off');
                  } catch {}
                  if (on && followIndex !== null) {
                    setFollowedIndex(followIndex);
                    setSelectedPdfIndex(followIndex);
                  }
                }}
              />
              跟著音檔{followEpisode ? `（第 ${followEpisode} 集）` : ''}
            </label>
          )}
        </div>

        <div className="pdf-actions">
          <a
            href={proxyUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="pdf-btn-secondary"
            title="新分頁開啟 PDF"
          >
            ↗️ 新分頁開啟
          </a>
          <a
            href={proxyUrl}
            download={activePdf.filename}
            className="pdf-btn-primary"
            title="下載 PDF"
          >
            ⬇️ 下載 PDF
          </a>
          <button
            onClick={() => setIsFullscreen(!isFullscreen)}
            className="pdf-btn-icon"
            title={isFullscreen ? '退出全螢幕' : '全螢幕預覽'}
          >
            {isFullscreen ? '✕ 關閉' : '⛶ 全螢幕'}
          </button>
        </div>
      </div>

      {inlineSupported ? (
        <div className="pdf-frame-container">
          <iframe
            src={`${proxyUrl}#toolbar=1&navpanes=1`}
            title={activePdf.filename || courseTitle}
            className="pdf-iframe"
            loading="lazy"
          />
        </div>
      ) : (
        // iOS/iPadOS cannot show more than page 1 of a PDF in an iframe, so draw
        // every page with pdf.js instead.
        <div className="pdf-frame-container">
          <PdfCanvasViewer key={proxyUrl} url={proxyUrl} title={activePdf.filename || courseTitle} />
        </div>
      )}
    </div>
  );
}
