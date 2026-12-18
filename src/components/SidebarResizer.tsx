'use client';

import { useEffect, useRef, useState } from 'react';
import {
  DEFAULT_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  clampSidebarWidth,
  sidebarWidthForKey
} from '@/lib/sidebarWidth';

interface SidebarResizerProps {
  /** Current stored width in CSS pixels. */
  width: number;
  /** Persist a new width. */
  onChange: (width: number) => void;
  /** Element whose left edge the width is measured from (the sidebar). */
  getSidebar: () => HTMLElement | null;
}

/**
 * Drag handle on the right edge of the desktop sidebar.
 *
 * Pointer events cover mouse, pen and touch (iPad); pointer capture keeps the
 * drag alive when the pointer leaves the thin handle. It is also a focusable
 * `separator`, so the arrow keys, Home, End and Enter (reset) work, and a
 * double click resets the default width. The mobile CSS hides it.
 */
export default function SidebarResizer({ width, onChange, getSidebar }: SidebarResizerProps) {
  const [dragging, setDragging] = useState(false);
  const frameRef = useRef(0);
  const pendingRef = useRef(width);

  // Body class gives the whole page the resize cursor and blocks text
  // selection while dragging; always removed, even on unmount mid-drag.
  useEffect(() => {
    if (!dragging) return;
    document.body.classList.add('sidebar-resizing');
    return () => {
      document.body.classList.remove('sidebar-resizing');
      if (frameRef.current) {
        cancelAnimationFrame(frameRef.current);
        frameRef.current = 0;
      }
    };
  }, [dragging]);

  /** The width on screen: the stored one, or the automatic one when none is stored (0). */
  const currentWidth = () => {
    if (width > 0) return width;
    const sidebar = getSidebar();
    return sidebar ? Math.round(sidebar.getBoundingClientRect().width) : DEFAULT_SIDEBAR_WIDTH;
  };

  const widthAt = (clientX: number) => {
    const sidebar = getSidebar();
    const left = sidebar ? sidebar.getBoundingClientRect().left : 0;
    return clampSidebarWidth(clientX - left, window.innerWidth);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    pendingRef.current = currentWidth();
    setDragging(true);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    pendingRef.current = widthAt(e.clientX);
    // One store write per animation frame.
    if (frameRef.current) return;
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = 0;
      onChange(pendingRef.current);
    });
  };

  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (frameRef.current) {
      cancelAnimationFrame(frameRef.current);
      frameRef.current = 0;
    }
    onChange(pendingRef.current);
    setDragging(false);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const next = sidebarWidthForKey(e.key, e.shiftKey, currentWidth(), window.innerWidth);
    if (next === null) return;
    e.preventDefault();
    onChange(next);
  };

  return (
    <div
      className={`sidebar-resizer${dragging ? ' is-dragging' : ''}`}
      role="separator"
      aria-orientation="vertical"
      aria-label="調整目錄寬度"
      aria-controls="course-drawer"
      aria-valuemin={MIN_SIDEBAR_WIDTH}
      aria-valuemax={MAX_SIDEBAR_WIDTH}
      aria-valuenow={width > 0 ? width : undefined}
      title="拖曳調整目錄寬度（雙擊還原）"
      tabIndex={0}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={() => onChange(DEFAULT_SIDEBAR_WIDTH)}
      onKeyDown={handleKeyDown}
    >
      <span className="sidebar-resizer-line" aria-hidden="true" />
    </div>
  );
}
