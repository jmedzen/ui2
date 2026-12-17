/**
 * Time-stamped bookmarks with an optional note (learning audit item 6).
 *
 * A note pins a moment in an episode: course, episode, second, and a line of
 * the reader's own words. Notes are the most personal learning data the site
 * holds, so they live with the rest in `localStorage`, are part of the backup
 * file and the sync, and deleting one leaves a small tombstone so a sync with
 * another device does not bring it back.
 */
import { browserStorage, type SafeStorage } from './playbackStore';
import { formatClock } from './courseProgress';

export const NOTES_KEY = 'fayun_notes_v1';
export const MAX_NOTES = 5000;
export const MAX_NOTE_TEXT = 2000;

export interface StudyNote {
  id: string;
  /** Last change (epoch ms): the newer copy wins when two devices merge. */
  at: number;
  created: number;
  courseId: number;
  courseName: string;
  /** Episode key as the player stores it (display name or filename). */
  episode: string;
  /** 0-based position of the episode in its course. */
  episodeIndex: number;
  /** Seconds into the episode. */
  t: number;
  text: string;
  deleted?: boolean;
}

type NoteMap = Record<string, StudyNote>;

function isNote(value: unknown): value is StudyNote {
  if (!value || typeof value !== 'object') return false;
  const n = value as Record<string, unknown>;
  return (
    typeof n.id === 'string' &&
    Number.isFinite(n.at) &&
    Number.isFinite(n.courseId) &&
    typeof n.episode === 'string' &&
    Number.isFinite(n.t) &&
    typeof n.text === 'string'
  );
}

export function readNoteMap(storage: SafeStorage | null = browserStorage()): NoteMap {
  if (!storage) return {};
  try {
    const raw = storage.getItem(NOTES_KEY);
    if (!raw) return {};
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const out: NoteMap = {};
    for (const [id, note] of Object.entries(value as Record<string, unknown>)) {
      if (isNote(note) && note.id === id) {
        out[id] = {
          ...note,
          courseName: typeof note.courseName === 'string' ? note.courseName : '',
          episodeIndex: Number.isFinite(note.episodeIndex) ? note.episodeIndex : 0,
          created: Number.isFinite(note.created) ? note.created : note.at,
          text: note.text.slice(0, MAX_NOTE_TEXT)
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

const listeners = new Set<() => void>();

export function subscribeNotes(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notifyNotes(): void {
  listeners.forEach((l) => l());
}

function writeNoteMap(map: NoteMap, storage: SafeStorage | null = browserStorage()): void {
  if (!storage) return;
  const kept = Object.values(map)
    .sort((a, b) => b.at - a.at)
    .slice(0, MAX_NOTES);
  try {
    storage.setItem(NOTES_KEY, JSON.stringify(Object.fromEntries(kept.map((n) => [n.id, n]))));
  } catch {}
  notifyNotes();
}

function newId(now: number): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${now.toString(36)}-${rand}`;
}

export function addNote(
  input: Omit<StudyNote, 'id' | 'at' | 'created' | 'deleted'>,
  storage: SafeStorage | null = browserStorage(),
  now: number = Date.now()
): StudyNote {
  const note: StudyNote = {
    ...input,
    t: Math.max(0, Math.floor(input.t)),
    text: input.text.slice(0, MAX_NOTE_TEXT),
    id: newId(now),
    at: now,
    created: now
  };
  const map = readNoteMap(storage);
  map[note.id] = note;
  writeNoteMap(map, storage);
  return note;
}

export function updateNoteText(
  id: string,
  text: string,
  storage: SafeStorage | null = browserStorage(),
  now: number = Date.now()
): void {
  const map = readNoteMap(storage);
  const note = map[id];
  if (!note || note.deleted) return;
  map[id] = { ...note, text: text.slice(0, MAX_NOTE_TEXT), at: now };
  writeNoteMap(map, storage);
}

/** Leaves a tombstone (no text) so a sync does not resurrect the note. */
export function deleteNote(id: string, storage: SafeStorage | null = browserStorage(), now: number = Date.now()): void {
  const map = readNoteMap(storage);
  const note = map[id];
  if (!note) return;
  map[id] = { ...note, text: '', deleted: true, at: now };
  writeNoteMap(map, storage);
}

/**
 * Undoes a delete: puts the note back with its text and a fresh timestamp,
 * so the restored copy also wins over the tombstone on other devices.
 */
export function restoreNote(
  note: StudyNote,
  storage: SafeStorage | null = browserStorage(),
  now: number = Date.now()
): void {
  const map = readNoteMap(storage);
  map[note.id] = { ...note, deleted: undefined, at: now };
  writeNoteMap(map, storage);
}

let snapshotRaw: string | null | undefined;
let snapshotValue: StudyNote[] = [];
const EMPTY: StudyNote[] = [];

/** Live notes (no tombstones), newest first. Stable identity for useSyncExternalStore. */
export function getNotesSnapshot(): StudyNote[] {
  const storage = browserStorage();
  let raw: string | null = null;
  try {
    raw = storage?.getItem(NOTES_KEY) ?? null;
  } catch {
    raw = null;
  }
  if (raw === snapshotRaw) return snapshotValue;
  snapshotRaw = raw;
  snapshotValue = Object.values(readNoteMap(storage))
    .filter((n) => !n.deleted)
    .sort((a, b) => b.created - a.created);
  return snapshotValue;
}

export function getNotesServerSnapshot(): StudyNote[] {
  return EMPTY;
}

/** A course's notes in listening order: by episode, then by time. */
export function notesForCourse(notes: readonly StudyNote[], courseId: number): StudyNote[] {
  return notes
    .filter((n) => n.courseId === courseId)
    .sort((a, b) => a.episodeIndex - b.episodeIndex || a.t - b.t);
}

/** Markdown export, grouped by course and episode. */
export function notesToMarkdown(notes: readonly StudyNote[], title = '玅境法軒 學習筆記'): string {
  const byCourse = new Map<number, StudyNote[]>();
  for (const n of notes) {
    if (n.deleted) continue;
    const list = byCourse.get(n.courseId);
    if (list) list.push(n);
    else byCourse.set(n.courseId, [n]);
  }
  const lines: string[] = [`# ${title}`, ''];
  for (const list of byCourse.values()) {
    const sorted = notesForCourse(list, list[0].courseId);
    lines.push(`## ${sorted[0].courseName || `課程 ${sorted[0].courseId}`}`, '');
    let lastEpisode = '';
    for (const n of sorted) {
      if (n.episode !== lastEpisode) {
        lines.push(`### 第 ${n.episodeIndex + 1} 集　${n.episode.replace(/\.[^.]+$/, '')}`, '');
        lastEpisode = n.episode;
      }
      lines.push(`- **${formatClock(n.t)}**　${n.text.trim() || '（書籤）'}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}
