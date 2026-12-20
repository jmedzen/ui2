'use client';

import React, { useEffect, useRef, useState } from 'react';
import Icon from './Icon';
import { useAudio } from '@/context/AudioContext';
import { addNote, MAX_NOTE_TEXT } from '@/lib/studyNotes';
import { formatClock } from '@/lib/courseProgress';
import { trackEvent } from '@/lib/usageStats';

/**
 * 🔖 in the player: pins the current moment of the episode, with an optional
 * line of the reader's own words. The time is taken when the button is
 * pressed, not when the note is saved, so typing does not shift it.
 */
export default function BookmarkButton({ className = '' }: { className?: string }) {
  const { currentTrack, currentTime } = useAudio();
  const [draft, setDraft] = useState<{ t: number; text: string } | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!draft) return;
    const timer = setTimeout(() => inputRef.current?.focus(), 0);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDraft(null);
    };
    const onDown = (e: MouseEvent | TouchEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setDraft(null);
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('touchstart', onDown);
    };
  }, [draft]);

  // Phones: the popover is a panel along the bottom edge. When the keyboard
  // opens, iOS keeps fixed elements where they were (behind the keyboard), so
  // lift the panel by the keyboard's height (virtual-keyboards.md › "keep
  // important parts of your interface visible while the virtual keyboard is
  // onscreen").
  useEffect(() => {
    if (!draft || typeof window === 'undefined' || !window.visualViewport) return;
    const vv = window.visualViewport;
    const update = () => {
      const keyboard = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      popoverRef.current?.style.setProperty('--kb-offset', `${Math.round(keyboard)}px`);
    };
    update();
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
    };
  }, [draft]);

  useEffect(() => {
    if (savedAt === null) return;
    const timer = setTimeout(() => setSavedAt(null), 2000);
    return () => clearTimeout(timer);
  }, [savedAt]);

  if (!currentTrack) return null;

  const save = () => {
    if (!draft) return;
    addNote({
      courseId: currentTrack.courseId,
      courseName: currentTrack.courseTitle,
      episode: currentTrack.filename,
      episodeIndex: currentTrack.index,
      t: draft.t,
      text: draft.text.trim()
    });
    trackEvent('note_add');
    setSavedAt(draft.t);
    setDraft(null);
  };

  return (
    <div className="bookmark-widget" ref={wrapRef}>
      <button
        type="button"
        className={`player-tool-btn ${className} ${draft ? 'active' : ''}`}
        onClick={() => (draft ? setDraft(null) : setDraft({ t: currentTime, text: '' }))}
        title="在這個時間點加書籤或筆記（B 鍵）"
        aria-label="加書籤或筆記"
        aria-expanded={Boolean(draft)}
        data-bookmark-button=""
      >
        <Icon name={savedAt !== null ? 'check' : 'bookmark'} />
        <span className="sheet-label bookmark-label">加書籤</span>
      </button>
      <span className="visually-hidden" role="status" aria-live="polite">
        {savedAt !== null ? `已在 ${formatClock(savedAt)} 加上書籤` : ''}
      </span>
      {draft && (
        <div className="bookmark-popover" role="dialog" aria-label="加書籤" ref={popoverRef}>
          <div className="bookmark-popover-title">
            第 {currentTrack.index + 1} 集 · {formatClock(draft.t)}
          </div>
          <textarea
            ref={inputRef}
            className="bookmark-input"
            rows={3}
            maxLength={MAX_NOTE_TEXT}
            placeholder="寫一句心得（可留空，只記時間點）"
            value={draft.text}
            onChange={(e) => setDraft({ ...draft, text: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                save();
              }
            }}
          />
          <div className="bookmark-actions">
            <button type="button" className="home-action-btn secondary" onClick={() => setDraft(null)}>
              取消
            </button>
            <button type="button" className="home-action-btn primary" onClick={save}>
              儲存
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
