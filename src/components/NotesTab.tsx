'use client';

import React, { useMemo, useState, useSyncExternalStore } from 'react';
import {
  deleteNote,
  getNotesServerSnapshot,
  getNotesSnapshot,
  notesForCourse,
  notesToMarkdown,
  restoreNote,
  subscribeNotes,
  updateNoteText,
  MAX_NOTE_TEXT,
  type StudyNote
} from '@/lib/studyNotes';
import { formatClock } from '@/lib/courseProgress';

interface NotesTabProps {
  courseId: number;
  courseName: string;
  /** Plays an episode of this course from a position. */
  onPlayAt: (episodeIndex: number, episodeKey: string, seconds: number) => void;
}

/** Downloads text as a file (notes export). */
export function downloadText(text: string, filename: string, type = 'text/markdown'): void {
  const url = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * 「我的筆記」 for one course: every bookmark in listening order, each one
 * playable from its moment, editable and removable.
 */
export default function NotesTab({ courseId, courseName, onPlayAt }: NotesTabProps) {
  const all = useSyncExternalStore(subscribeNotes, getNotesSnapshot, getNotesServerSnapshot);
  const notes = useMemo(() => notesForCourse(all, courseId), [all, courseId]);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  /** The note just deleted, offered back until the reader moves on. */
  const [lastDeleted, setLastDeleted] = useState<StudyNote | null>(null);

  const undoBar = lastDeleted && (
    <div className="notes-undo-bar" role="status">
      <span>已刪除一則筆記。</span>
      <button
        type="button"
        className="home-action-btn secondary"
        onClick={() => {
          restoreNote(lastDeleted);
          setLastDeleted(null);
        }}
      >
        復原
      </button>
      <button type="button" className="note-action" onClick={() => setLastDeleted(null)} aria-label="關閉提示">
        關閉
      </button>
    </div>
  );

  if (notes.length === 0) {
    return (
      <div className="notes-empty">
        {undoBar}
        <p>還沒有這門課的筆記。</p>
        <p className="notes-empty-hint">
          聽講時按播放列的書籤鈕（電腦可按 B 鍵），就能在當下的時間點記一句心得；之後在這裡點時間即可回到那一段重聽。
        </p>
      </div>
    );
  }

  return (
    <div className="notes-tab">
      {undoBar}
      <div className="notes-toolbar">
        <span className="notes-count">共 {notes.length} 則筆記</span>
        <button
          type="button"
          className="home-action-btn secondary"
          onClick={() => downloadText(notesToMarkdown(notes, `${courseName} 學習筆記`), `${courseName}-筆記.md`)}
        >
          匯出筆記（Markdown）
        </button>
      </div>
      <ul className="notes-list">
        {notes.map((note) => (
          <li key={note.id} className="note-item">
            <button
              type="button"
              className="note-time"
              onClick={() => onPlayAt(note.episodeIndex, note.episode, note.t)}
              title="從這個時間點播放"
              aria-label={`播放第 ${note.episodeIndex + 1} 集 ${formatClock(note.t)}`}
            >
              ▶ 第 {note.episodeIndex + 1} 集 · {formatClock(note.t)}
            </button>
            {editing?.id === note.id ? (
              <div className="note-edit">
                <textarea
                  className="bookmark-input"
                  rows={3}
                  maxLength={MAX_NOTE_TEXT}
                  value={editing.text}
                  autoFocus
                  aria-label="筆記內容"
                  onChange={(e) => setEditing({ id: note.id, text: e.target.value })}
                />
                <div className="bookmark-actions">
                  <button type="button" className="home-action-btn secondary" onClick={() => setEditing(null)}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="home-action-btn primary"
                    onClick={() => {
                      updateNoteText(note.id, editing.text.trim());
                      setEditing(null);
                    }}
                  >
                    儲存
                  </button>
                </div>
              </div>
            ) : (
              <p className={`note-text ${note.text ? '' : 'empty'}`}>{note.text || '（只有書籤，沒有文字）'}</p>
            )}
            {editing?.id !== note.id && (
              <div className="note-actions">
                <button type="button" className="note-action" onClick={() => setEditing({ id: note.id, text: note.text })}>
                  編輯
                </button>
                <button
                  type="button"
                  className="note-action danger"
                  onClick={() => {
                    // No confirmation dialog: deleting is common and undoable
                    // (Apple HIG alerts.md), so the 復原 bar below brings it back.
                    setLastDeleted(note);
                    deleteNote(note.id);
                  }}
                >
                  刪除
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
