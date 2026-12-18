'use client';

import { COMPACT_QUERY } from '@/lib/useCompactLayout';
import React, { useState, useEffect, useRef, useMemo, useCallback, useSyncExternalStore } from 'react';
import Icon from './Icon';
import { CourseItem } from '@/types/course';
import { useAudio } from '@/context/AudioContext';
import { getKeyedStringStore } from '@/lib/stringStore';
import { useAudioTracks } from '@/lib/useAudioTracks';
import { useVideoTracks } from '@/lib/useVideoTracks';
import { usePdfTracks } from '@/lib/usePdfTracks';
import { EPISODE_BATCH_SIZE } from '@/lib/courseMedia';
import {
  subscribeProgress,
  getCourseProgressSnapshot,
  getCourseProgressServerSnapshot,
  getCourseCompletedSnapshot,
  getCourseCompletedServerSnapshot,
  resumeTimeFor
} from '@/lib/playbackStore';
import { summarizeCourse, recordCourseEpisodeCount, formatClock } from '@/lib/courseProgress';
import { trackEvent } from '@/lib/usageStats';
import { pdfIndexForEpisode } from '@/lib/pdfEpisodeMatch';
import { courseGuide } from '@/lib/courseGuide';
import {
  getOfflineMediaServerSnapshot,
  getOfflineMediaSnapshot,
  isSavedOffline,
  offlineSupport,
  saveForOffline,
  subscribeOfflineMedia
} from '@/lib/offlineMedia';
import { getPlayCountsServerSnapshot, getPlayCountsSnapshot, subscribeListening } from '@/lib/listeningStats';
import VideoPlayer from './VideoPlayer';
import PdfViewer from './PdfViewer';
import ListErrorState from './ListErrorState';
import AudioTab from './AudioTab';
import NotesTab from './NotesTab';
import CourseFooter from './CourseFooter';
import { useAutoRetry } from '@/lib/useAutoRetry';
import type { DirKey, DirMediaFilter } from '@/lib/catalogDirectory';
import type { CatalogNews } from '@/lib/recentUpdates';
import { getNotesServerSnapshot, getNotesSnapshot, subscribeNotes } from '@/lib/studyNotes';

interface CourseDetailProps {
  course: CourseItem;
  isZenMode?: boolean;
  onToggleZenMode?: () => void;
  onGoHome?: () => void;
  /** Whether this course is in the reader's favorites list. */
  isFavorite?: boolean;
  onToggleFavorite?: () => void;
  /**
   * Episode to start as soon as the audio list resolves, with its position.
   *
   * Used by the home page's "continue listening" card and by a deep link that
   * names an episode: the track list is discovered asynchronously, so the
   * request has to survive until the list exists.
   */
  autoPlayRequest?: AutoPlayRequest | null;
  /** Called once the request has been honoured, so it is not replayed. */
  onAutoPlayConsumed?: () => void;
  /**
   * Bumped by the player's course link: scroll the list to the playing
   * episode, even when this course is already open.
   */
  focusPlayingToken?: number;
  /** 1-based episode from a shared /course/<id>/ep/<n> link, shown once. */
  focusEpisode?: number | null;
  onFocusEpisodeConsumed?: () => void;
  /** Series placement, when the course is one part of a longer study. */
  series?: SeriesPlacement | null;
  /** Opens another course (series navigation). */
  onOpenCourse?: (course: CourseItem) => void;
  /** Opens another course and starts its first episode. */
  onStartCourse?: (course: CourseItem) => void;
  /** The whole catalog, for the footer's related courses and categories. */
  courses?: readonly CourseItem[];
  /** 「最近更新」 for the footer. */
  catalogNews?: CatalogNews | null;
  /** Opens a directory page (footer links). */
  onOpenDirectory?: (dir: DirKey, filter: DirMediaFilter) => void;
}

/**
 * Starts an episode once the list exists. With `next`, the episode AFTER the
 * named one starts from the top (the home card after a finished episode).
 */
export interface AutoPlayRequest {
  filename: string;
  position: number;
  next?: boolean;
  /** Start the course's first episode (the next part of a series). */
  first?: boolean;
}

/** Where this course sits in its series (本地分 卷 3 of 50, …). */
export interface SeriesPlacement {
  title: string;
  /** 0-based. */
  position: number;
  total: number;
  prev: CourseItem | null;
  next: CourseItem | null;
}

const MIN_SPLIT_RATIO = 25;
const MAX_SPLIT_RATIO = 75;
const DEFAULT_SPLIT_RATIO = 50;

const splitRatioStore = getKeyedStringStore<number>({
  key: 'fayun_split_ratio',
  fallback: DEFAULT_SPLIT_RATIO,
  parse: (raw) => {
    const val = parseFloat(raw);
    return !isNaN(val) && val >= MIN_SPLIT_RATIO && val <= MAX_SPLIT_RATIO
      ? val
      : DEFAULT_SPLIT_RATIO;
  },
  serialize: (value) =>
    String(Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, value)))
});

/**
 * Per-course tab and video-position stores.
 *
 * The key includes the course id because the stored preference is
 * per-course (`fayun_last_tab_<id>`); the factory caches by key, so the
 * snapshot identity stays stable while the same course is open.
 */
const tabStoreFor = (courseId: number) =>
  getKeyedStringStore<ActiveTab>({
    key: `fayun_last_tab_${courseId}`,
    fallback: 'audio',
    parse: (raw) => (isActiveTab(raw) ? raw : 'audio'),
    serialize: (value) => value
  });

const videoIndexStoreFor = (courseId: number) =>
  getKeyedStringStore<number>({
    key: `fayun_last_video_idx_${courseId}`,
    fallback: 0,
    parse: (raw) => {
      const parsed = parseInt(raw, 10);
      return !isNaN(parsed) && parsed >= 0 ? parsed : 0;
    },
    serialize: (value) => String(Math.max(0, Math.floor(value)))
  });

/** Tabs the detail pane can show; also used to validate the stored value. */
type ActiveTab = 'audio' | 'video' | 'pdf' | 'info' | 'split' | 'study' | 'notes';

const ACTIVE_TABS: readonly ActiveTab[] = ['audio', 'video', 'pdf', 'info', 'split', 'study', 'notes'];

/**
 * Validates a value read back from localStorage.
 *
 * The stored tab is user-writable and survives upgrades, so it is narrowed
 * rather than cast: a stale or hand-edited value previously went through
 * `as any` and put an unknown string into state.
 */
function isActiveTab(value: unknown): value is ActiveTab {
  return typeof value === 'string' && (ACTIVE_TABS as readonly string[]).includes(value);
}


export default function CourseDetail({
  course,
  isZenMode,
  onToggleZenMode,
  onGoHome,
  isFavorite,
  onToggleFavorite,
  autoPlayRequest,
  onAutoPlayConsumed,
  focusPlayingToken,
  focusEpisode,
  onFocusEpisodeConsumed,
  series,
  onOpenCourse,
  onStartCourse,
  courses,
  catalogNews,
  onOpenDirectory
}: CourseDetailProps) {
  const { currentTrack, isPlaying, playTrack, togglePlay, seekTo, recordCompleted } = useAudio();


  /** Episode index to scroll into view once it is rendered. */
  const [pendingScrollIndex, setPendingScrollIndex] = useState<number | null>(null);

  const [selectedVolume, setSelectedVolume] = useState<string>('all');
  const [episodeSearch, setEpisodeSearch] = useState<string>('');

  /**
   * Bumped by the retry buttons to re-run discovery.
   *
   * The hooks depend on `course`, so re-running them needs a dependency that
   * changes without the course itself changing.
   */
  const [reloadToken, setReloadToken] = useState<number>(0);
  const retryLoad = () => setReloadToken((n) => n + 1);

  /*
   * Per-list tokens for automatic retries. An automatic retry re-runs only the
   * list that failed, so a working audio list (possibly playing) is not
   * cleared and re-fetched because the handout listing is down. Each hook sees
   * `reloadToken + its own token`, which changes when either one does.
   */
  const [audioAutoToken, setAudioAutoToken] = useState<number>(0);
  const [videoAutoToken, setVideoAutoToken] = useState<number>(0);
  const [pdfAutoToken, setPdfAutoToken] = useState<number>(0);
  const retryAudio = useCallback(() => setAudioAutoToken((n) => n + 1), []);
  const retryVideo = useCallback(() => setVideoAutoToken((n) => n + 1), []);
  const retryPdf = useCallback(() => setPdfAutoToken((n) => n + 1), []);

  // Discovery for the three lists lives in its own hooks; each owns its own
  // loading and failure state so a broken video listing cannot mask the audio
  // list's status.
  const { tracks: audioTracks, availableVolumes, isLoading: isLoadingAudio, error: audioError } =
    useAudioTracks(course, reloadToken + audioAutoToken);
  const { tracks: videoTracks, isLoading: isLoadingVideo, error: videoError } =
    useVideoTracks(course, reloadToken + videoAutoToken);
  const { tracks: pdfTracks, isLoading: isLoadingPdf, error: pdfError } =
    usePdfTracks(course, reloadToken + pdfAutoToken);

  // One automatic retry loop per list per course (see useAutoRetry).
  const audioAutoRetry = useAutoRetry({
    key: `audio:${course.id}`, failed: audioError !== null, loading: isLoadingAudio, retry: retryAudio
  });
  const videoAutoRetry = useAutoRetry({
    key: `video:${course.id}`, failed: videoError !== null, loading: isLoadingVideo, retry: retryVideo
  });
  const pdfAutoRetry = useAutoRetry({
    key: `pdf:${course.id}`, failed: pdfError !== null, loading: isLoadingPdf, retry: retryPdf
  });
  /** Audio + handout side by side, for the 413 courses that have both. */
  const hasStudyView = pdfTracks.length > 0 && audioTracks.length > 0;

  // Draggable Split-Screen Ratio
  /**
   * Reader-adjusted split-pane width, persisted across visits.
   *
   * Held in a module-level store rather than restored by a mount effect: the
   * pane must not paint at the default width and then jump, and writing state
   * from an effect is the pattern the hooks rules reject.
   */
  const splitRatio = useSyncExternalStore(
    splitRatioStore.subscribe,
    splitRatioStore.getSnapshot,
    splitRatioStore.getServerSnapshot
  );
  const setSplitRatio = (value: number) => splitRatioStore.set(value);
  const splitContainerRef = useRef<HTMLDivElement | null>(null);

  // Drag listeners are registered on window; keep handles so an unmount in the
  // middle of a drag (e.g. switching course) cannot leave them attached.
  const splitDragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      splitDragCleanupRef.current?.();
      splitDragCleanupRef.current = null;
    };
  }, []);

  const handleSplitMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    const container = splitContainerRef.current;
    if (!container) return;

    // Replace any previous drag session instead of stacking listeners.
    splitDragCleanupRef.current?.();

    let frame = 0;
    let pendingRatio = splitRatio;

    const handleMouseMove = (moveEvent: MouseEvent) => {
      const rect = container.getBoundingClientRect();
      if (rect.width === 0) return;
      pendingRatio = Math.max(25, Math.min(75, ((moveEvent.clientX - rect.left) / rect.width) * 100));
      // Coalesce mousemove into one state update per animation frame.
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        setSplitRatio(pendingRatio);
      });
    };

    const handleMouseUp = () => {
      splitDragCleanupRef.current?.();
      splitDragCleanupRef.current = null;
      // Through the store, so subscribers update and the write is not a second
      // path to a key the store already owns.
      splitRatioStore.set(Number(pendingRatio.toFixed(1)));
    };

    const cleanup = () => {
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };

    splitDragCleanupRef.current = cleanup;
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
  };


  const hasVideo = Boolean(course.video_path || (course.name && course.name.includes('本地分')));

  // Reset the tab during render when the course changes.
  //
  /**
   * Per-course tab and video position, restored from storage.
   *
   * These are read during render from keyed stores instead of being pushed into
   * state by a mount effect. The old effect had two problems it could not solve:
   * it ran after the first paint (so the previous course's tab showed for one
   * frame), and it wrote state on every mount/course change, which is the
   * cascading-render pattern the hooks rules reject.
   *
   * The manual override below is tagged with the course it belongs to, so the
   * stored value wins again as soon as a different course is opened.
   */
  const tabOverride = useSyncExternalStore(
    tabStoreFor(course.id).subscribe,
    tabStoreFor(course.id).getSnapshot,
    tabStoreFor(course.id).getServerSnapshot
  );

  // A stored `video`/`split` tab is not reachable for a course with no video, so
  // it falls back to the audio tab rather than rendering an empty pane.
  const activeTab: ActiveTab =
    ((tabOverride === 'video' || tabOverride === 'split') && !hasVideo) ||
    (tabOverride === 'study' && !isLoadingPdf && pdfTracks.length === 0)
      ? 'audio'
      : tabOverride;

  const setActiveTab = (tab: ActiveTab) => {
    tabStoreFor(course.id).set(tab);
  };

  const savedVideoIndex = useSyncExternalStore(
    videoIndexStoreFor(course.id).subscribe,
    videoIndexStoreFor(course.id).getSnapshot,
    videoIndexStoreFor(course.id).getServerSnapshot
  );

  // Seeded from the stored value once per course, then owned by the component.
  const [currentVideoIndex, setCurrentVideoIndex] = useState<number>(savedVideoIndex);
  const [videoIndexCourseId, setVideoIndexCourseId] = useState<number>(course.id);
  if (videoIndexCourseId !== course.id) {
    setVideoIndexCourseId(course.id);
    setCurrentVideoIndex(savedVideoIndex);
  }

  /**
   * Persists the video position for this course.
   *
   * A write to storage, not a state update, so it belongs in an effect: doing it
   * inside the render-phase clamp below would touch `localStorage` and notify
   * subscribers while rendering, which is not allowed.
   */
  useEffect(() => {
    videoIndexStoreFor(course.id).set(currentVideoIndex);
  }, [course.id, currentVideoIndex]);

  const handleVideoIndexChange = (idx: number) => {
    setCurrentVideoIndex(idx);
  };

  // The index actually handed to VideoPlayer. Guards both the lookup it does
  // (`tracks[currentTrackIndex]`) and its "第 N / M 集" label against a stale
  // saved index, for the frames before the clamp below has run. The stored value
  // itself is left untouched so persistence still round-trips.
  const safeVideoIndex =
    videoTracks.length > 0 && currentVideoIndex >= videoTracks.length ? 0 : currentVideoIndex;

  // Clamp the restored video index against the discovered list.
  //
  // The restore above runs while `videoTracks` is still empty, so an index that
  // was valid when it was saved can outlive the list it was saved against: a
  // renumbered/auto-healed listing, one of the discovery-dependent 本地分
  // volumes, or a shrunk /api/list-files result. VideoPlayer resolves
  // `tracks[currentTrackIndex]`, so an out-of-range index made it bail out and
  // the whole pane rendered blank — no video, no nav, no empty state.
  //
  // Adjusted during render (the same idiom as the tab reset above) so the very
  // first commit that has a non-empty list already shows episode 1. An empty
  // list is deliberately not clamped: the saved index is kept so a transient
  // discovery failure can still restore the episode the user was watching.
  const [videoListLength, setVideoListLength] = useState<number>(videoTracks.length);
  if (videoListLength !== videoTracks.length) {
    setVideoListLength(videoTracks.length);
    if (videoTracks.length > 0 && currentVideoIndex >= videoTracks.length) {
      // Also resets the stored index: leaving a now-invalid value in storage
      // made the clamp re-run on every future visit for this course.
      handleVideoIndexChange(0);
    }
  }

  /**
   * The tab bar shows five tabs at most (Apple HIG segmented-controls.md:
   * "no more than about five segments on iPhone"; there used to be seven).
   * The two side-by-side reading modes live inside 講義 as a 閱讀方式 switch,
   * so 'study' and 'split' highlight the 講義 tab.
   */
  const primaryTab: ActiveTab = activeTab === 'study' || activeTab === 'split' ? 'pdf' : activeTab;
  const hasSplitView = hasVideo && pdfTracks.length > 0;

  const handleTabClick = (tab: ActiveTab) => {
    if ((tab === 'video' || tab === 'split') && !hasVideo) {
      return;
    }
    // Opening the video tab no longer pauses the audio by itself: a reader
    // could switch tabs to look and lose their place in the lecture. The
    // video player pauses the audio when a video actually starts playing.
    // The store persists and notifies subscribers; no separate localStorage
    // write here, which would be a second path to the same key.
    if (tab === 'study' && activeTab !== 'study') trackEvent('pdf_follow');
    setActiveTab(tab);
    revealTabContent(tab);
  };

  /**
   * Phones: the tab row sticks under the top bar, so a reader deep in a long
   * episode list can switch to 講義 without scrolling back. After a switch,
   * bring the new tab's content to the top when the tabs were scrolled past
   * or still sat low on the first screen (an iPhone SE shows them at the
   * bottom edge, with the content below the fold).
   */
  const revealTabContent = (tab?: ActiveTab) => {
    if (typeof window === 'undefined' || !window.matchMedia(COMPACT_QUERY).matches) return;
    const behavior: ScrollBehavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
    requestAnimationFrame(() => {
      // 講義 and 影音: the reader or the video itself goes right under the
      // sticky tabs. Their header rows used to leave about 90 px of the
      // handout, and the video below the fold, on the first screen.
      if (tab === 'pdf' || tab === 'study' || tab === 'split' || tab === 'video') {
        const media = document.querySelector<HTMLElement>(
          tab === 'video' ? '.content-card .video-player-card' : '.content-card .pdf-viewer-card'
        );
        if (media) {
          media.scrollIntoView({ block: 'start', behavior });
          return;
        }
      }
      const card = document.querySelector<HTMLElement>('.content-card');
      if (!card) return;
      const top = card.getBoundingClientRect().top;
      if (top < 0 || top > window.innerHeight * 0.45) {
        card.scrollIntoView({ block: 'start', behavior });
      }
    });
  };

  /**
   * ← → Home End move between the course tabs (the WAI tabs pattern): only
   * the selected tab is in the Tab order, the arrows pick the others.
   */
  const handleTabListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const order: ActiveTab[] = ['audio'];
    if (hasVideo) order.push('video');
    order.push('pdf');
    order.push('notes');
    order.push('info');
    const i = order.indexOf(primaryTab);
    let next: ActiveTab | null = null;
    if (e.key === 'ArrowRight') next = order[(i + 1) % order.length];
    else if (e.key === 'ArrowLeft') next = order[(i - 1 + order.length) % order.length];
    else if (e.key === 'Home') next = order[0];
    else if (e.key === 'End') next = order[order.length - 1];
    if (!next) return;
    e.preventDefault();
    handleTabClick(next);
    requestAnimationFrame(() => document.getElementById(`course-tab-${next}`)?.focus());
  };

  const handleVideoSelect = (idx: number) => {
    if (idx >= 0 && idx < videoTracks.length) {
      // The persistence effect watches `currentVideoIndex` and writes it, so no
      // direct storage write here.
      handleVideoIndexChange(idx);
      if (isPlaying) {
        togglePlay();
      }
    }
  };

  // Reset the volume filter and the episode search when the course changes.
  //
  // Done during render (the same idiom as the tab reset above) so the first
  // commit for the new course already shows the unfiltered list instead of
  // briefly applying the previous course's volume, which matched nothing and
  // rendered an empty episode list for one frame.
  const [filtersCourseId, setFiltersCourseId] = useState<number>(course.id);
  if (filtersCourseId !== course.id) {
    setFiltersCourseId(course.id);
    setSelectedVolume('all');
    // No need to clear the volume list here: `useAudioTracks` resets both the
    // tracks and the volume list when the course changes.
    setEpisodeSearch('');
  }

  /**
   * Honours a pending "start this episode" request.
   *
   * The track list is discovered asynchronously, so the request can arrive
   * before there is anything to play. This waits for both the list and the
   * request, matches by filename (the URL carries the episode's identity, not
   * its position, since the list order is not guaranteed), and only then
   * consumes the request — a failed match leaves it pending rather than
   * silently dropping the user somewhere else.
   */
  useEffect(() => {
    if (!autoPlayRequest || audioTracks.length === 0) return;

    if (autoPlayRequest.first) {
      const first = audioTracks.find((t) => t.index === 0) ?? audioTracks[0];
      playTrack(
        course.name,
        course.id,
        audioTracks.map((t) => ({
          filename: t.displayName || t.filename,
          url: t.url,
          proxyUrl: t.proxyUrl,
          index: t.index
        })),
        first.index
      );
      // A one-shot response to the consumed request, as below.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setPendingScrollIndex(first.index);
      onAutoPlayConsumed?.();
      return;
    }

    const named =
      audioTracks.find((t) => (t.displayName || t.filename) === autoPlayRequest.filename) ||
      audioTracks.find((t) => t.filename === autoPlayRequest.filename) ||
      audioTracks.find((t) => t.filename.includes(autoPlayRequest.filename));
    if (!named) return;
    const target = autoPlayRequest.next
      ? audioTracks.find((t) => t.index === named.index + 1)
      : named;
    if (!target) {
      // The finished episode was the last one: carry on with the next part
      // of the series, if there is one.
      onAutoPlayConsumed?.();
      const nextPart = series?.next ?? null;
      if (nextPart && onStartCourse) onStartCourse(nextPart);
      return;
    }

    playTrack(
      course.name,
      course.id,
      audioTracks.map((t) => ({
        filename: t.displayName || t.filename,
        url: t.url,
        proxyUrl: t.proxyUrl,
        index: t.index
      })),
      target.index,
      autoPlayRequest.next ? undefined : autoPlayRequest.position
    );
    // Show the started episode too (it may be past the first batch): a
    // one-shot response to the consumed request, not a render cascade.
    setPendingScrollIndex(target.index);
    onAutoPlayConsumed?.();
  }, [autoPlayRequest, audioTracks, course.name, course.id, playTrack, onAutoPlayConsumed, series?.next, onStartCourse]);

  // Partly heard episodes of this course, for the 「聽到 12:30」 marks.
  const episodeProgress = useSyncExternalStore(
    subscribeProgress,
    () => getCourseProgressSnapshot(course.id),
    getCourseProgressServerSnapshot
  );

  // Episodes heard to the end, for the 「✓ 已聽完」 marks.
  const episodeCompleted = useSyncExternalStore(
    subscribeProgress,
    () => getCourseCompletedSnapshot(course.id),
    getCourseCompletedServerSnapshot
  );

  const allNotes = useSyncExternalStore(subscribeNotes, getNotesSnapshot, getNotesServerSnapshot);
  const guide = useMemo(() => courseGuide(course), [course]);
  const canSaveOffline = useSyncExternalStore(offlineSupport.subscribe, offlineSupport.get, offlineSupport.server);
  const offlineSet = useSyncExternalStore(subscribeOfflineMedia, getOfflineMediaSnapshot, getOfflineMediaServerSnapshot);
  /** 「下載接下來 3 集」: progress text while saving, then the outcome. */
  const [offlineStatus, setOfflineStatus] = useState<{ courseId: number; text: string; busy: boolean } | null>(null);
  const allPlayCounts = useSyncExternalStore(subscribeListening, getPlayCountsSnapshot, getPlayCountsServerSnapshot);
  const playCounts = useMemo(() => {
    const prefix = `${course.id}/`;
    const out: Record<string, number> = {};
    for (const [k, n] of Object.entries(allPlayCounts)) if (k.startsWith(prefix)) out[k.slice(prefix.length)] = n;
    return out;
  }, [allPlayCounts, course.id]);
  const noteCount = useMemo(() => allNotes.filter((n) => n.courseId === course.id).length, [allNotes, course.id]);

  /** Course-level progress: 「已聽完 12 / 40 集」 and the one-tap next step. */
  const episodeKeys = useMemo(
    () => audioTracks.map((t) => t.displayName || t.filename),
    [audioTracks]
  );
  const courseSummary = useMemo(
    () => summarizeCourse(episodeKeys, episodeProgress, episodeCompleted),
    [episodeKeys, episodeProgress, episodeCompleted]
  );

  /** The next three episodes from where the reader is, for offline saving. */
  const upcomingTracks = useMemo(() => {
    const start = courseSummary.next?.index ?? 0;
    return audioTracks.slice(start, start + 3);
  }, [audioTracks, courseSummary.next?.index]);
  const upcomingSaved = upcomingTracks.length > 0 && upcomingTracks.every((t) => isSavedOffline(t.proxyUrl, offlineSet));
  const handleSaveOffline = async () => {
    const tracks = upcomingTracks;
    if (tracks.length === 0) return;
    const id = course.id;
    trackEvent('offline_download');
    setOfflineStatus({ courseId: id, text: `下載中 0 / ${tracks.length}…`, busy: true });
    const result = await saveForOffline(
      tracks.map((t) => t.proxyUrl),
      (done, total) => setOfflineStatus({ courseId: id, text: `下載中 ${done} / ${total}…`, busy: true })
    );
    const first = tracks[0].index + 1;
    const last = tracks[tracks.length - 1].index + 1;
    setOfflineStatus({
      courseId: id,
      busy: false,
      text:
        result.failed === 0
          ? `✓ 第 ${first}${last > first ? `–${last}` : ''} 集已可離線收聽`
          : `已存 ${result.saved} 集，${result.failed} 集未能下載（檔案過大或網路中斷）`
    });
  };

  /**
   * The handout of the episode in the player (when it is from this course),
   * so the handout tab can follow the audio.
   */
  const playingEpisode = useMemo(() => {
    if (!currentTrack || currentTrack.courseId !== course.id) return null;
    return audioTracks.find((t) => (t.displayName || t.filename) === currentTrack.filename) ?? null;
  }, [currentTrack, course.id, audioTracks]);
  const followPdfIndex = useMemo(
    () =>
      playingEpisode
        ? pdfIndexForEpisode(
            pdfTracks.map((p) => p.filename),
            playingEpisode.index,
            playingEpisode.displayName || playingEpisode.filename,
            audioTracks.length
          )
        : null,
    [playingEpisode, pdfTracks, audioTracks.length]
  );
  const followEpisode = playingEpisode ? playingEpisode.index + 1 : null;

  /**
   * The episode in the player, when it is from this course: the progress card
   * and the footer speak about it (「正在聽第 2 集」) instead of the stored
   * summary, which only learns of an episode after 15 s of listening and
   * otherwise kept saying 「尚未開始」 while episode 2 was playing.
   */
  const nowPlaying = playingEpisode ? { index: playingEpisode.index, playing: isPlaying } : null;

  // Remember how many episodes this course really has, so the home page can
  // show 「12 / 40」 for it without discovering the list again.
  useEffect(() => {
    if (isLoadingAudio || audioError || audioTracks.length === 0) return;
    recordCourseEpisodeCount(course.id, audioTracks.length);
  }, [course.id, audioTracks.length, isLoadingAudio, audioError]);

  /**
   * Video-only courses: a video watched to the end counts like an episode
   * heard, so the course shows up in 「我的學習」 with 「n / N」. Courses with
   * audio keep counting the audio list (their videos are the same lectures).
   */
  const videoOnly = !course.audio_path && videoTracks.length > 0;
  useEffect(() => {
    if (videoOnly) recordCourseEpisodeCount(course.id, videoTracks.length);
  }, [videoOnly, course.id, videoTracks.length]);
  const watchedVideos = useMemo(
    () => (videoOnly ? new Set(Object.keys(episodeCompleted)) : undefined),
    [videoOnly, episodeCompleted]
  );
  const handleVideoEnded = useCallback(
    (track: { filename: string; displayName?: string }) => {
      if (videoOnly) recordCompleted(course.id, track.displayName || track.filename);
    },
    [videoOnly, recordCompleted, course.id]
  );

  // Counted once when the last unheard episode of a course is finished while
  // the course is open (not when an already finished course is opened).
  const wasAllDoneRef = useRef<{ id: number; done: boolean } | null>(null);
  useEffect(() => {
    if (courseSummary.total === 0) return;
    const prev = wasAllDoneRef.current;
    if (prev && prev.id === course.id && !prev.done && courseSummary.allDone) {
      trackEvent('course_complete');
    }
    wasAllDoneRef.current = { id: course.id, done: courseSummary.allDone };
  }, [course.id, courseSummary.allDone, courseSummary.total]);

  /** Starts an episode of this course from a position and shows it in the list. */
  const startEpisode = useCallback(
    (index: number, position: number) => {
      const track = audioTracks.find((t) => t.index === index);
      if (!track) return;
      if (
        currentTrack?.courseId === course.id &&
        currentTrack.filename === (track.displayName || track.filename)
      ) {
        if (position > 0) seekTo(position);
        if (!isPlaying) togglePlay();
      } else {
        playTrack(
          course.name,
          course.id,
          audioTracks.map((t) => ({
            filename: t.displayName || t.filename,
            url: t.url,
            proxyUrl: t.proxyUrl,
            index: t.index
          })),
          index,
          position > 0 ? position : undefined
        );
      }
      setPendingScrollIndex(index);
    },
    [audioTracks, currentTrack, course.id, course.name, isPlaying, playTrack, togglePlay, seekTo]
  );

  const filteredAudioTracks = useMemo(() => audioTracks.filter((t) => {
    const matchVol = selectedVolume === 'all' || t.volume === selectedVolume;
    const q = episodeSearch.trim().toLowerCase();
    // A bare number also finds that episode by its position (第 120 集).
    const matchSearch = q
      ? ((/^\d+$/.test(q) && t.index + 1 === Number(q)) ||
         t.filename.toLowerCase().includes(q) ||
         (t.displayName && t.displayName.toLowerCase().includes(q)) ||
         (t.volume && t.volume.toLowerCase().includes(q)))
      : true;
    return matchVol && matchSearch;
  }), [audioTracks, selectedVolume, episodeSearch]);

  /**
   * How many episodes are in the DOM.
   *
   * 瑜伽師地論 has 969 episodes. Rendering them all produced 7,945 DOM nodes and
   * 986 buttons in one commit, which made scrolling stutter on mid-range phones
   * and re-rendered the whole list on every keystroke in the episode search.
   * Batches of 100 keep the first paint cheap and grow on demand.
   */
  const [visibleCount, setVisibleCount] = useState<number>(EPISODE_BATCH_SIZE);

  // A new filter (or a new course) starts again from the first batch.
  const [batchedFor, setBatchedFor] = useState<string>(`${course.id}::${selectedVolume}::${episodeSearch}`);
  if (batchedFor !== `${course.id}::${selectedVolume}::${episodeSearch}`) {
    setBatchedFor(`${course.id}::${selectedVolume}::${episodeSearch}`);
    setVisibleCount(EPISODE_BATCH_SIZE);
  }

  const visibleAudioTracks = visibleCount >= filteredAudioTracks.length
    ? filteredAudioTracks
    : filteredAudioTracks.slice(0, visibleCount);
  const hasMoreEpisodes = visibleCount < filteredAudioTracks.length;

  /**
   * Where 「跳到」 goes: the episode in the player when it belongs to this
   * course, otherwise the most recently saved partly heard one.
   */
  const jumpTarget = useMemo(() => {
    if (audioTracks.length === 0) return null;
    const nameOf = (t: (typeof audioTracks)[number]) => t.displayName || t.filename;
    if (currentTrack && currentTrack.courseId === course.id) {
      const playing = audioTracks.find((t) => nameOf(t) === currentTrack.filename);
      if (playing) return { index: playing.index, label: '跳到正在播放' };
    }
    let best: { name: string; at: number } | null = null;
    for (const [name, p] of Object.entries(episodeProgress)) {
      if (resumeTimeFor(p) <= 0) continue;
      if (!best || p.at > best.at) best = { name, at: p.at };
    }
    if (!best) return null;
    const heard = audioTracks.find((t) => nameOf(t) === best!.name);
    return heard ? { index: heard.index, label: '跳到上次聽到' } : null;
  }, [audioTracks, currentTrack, course.id, episodeProgress]);

  /**
   * Shows an episode in the list: drops filters that hide it, grows the
   * batch far enough to render it, and scrolls to it after the commit.
   */
  const revealEpisode = useCallback((index: number) => {
    const position = audioTracks.findIndex((t) => t.index === index);
    if (position < 0) return;
    setSelectedVolume('all');
    setEpisodeSearch('');
    // Record the unfiltered key too, so the render-phase batch reset below
    // does not shrink the list straight back to the first 100.
    setBatchedFor(`${course.id}::all::`);
    setVisibleCount((n) => Math.max(n, Math.ceil((position + 1) / EPISODE_BATCH_SIZE) * EPISODE_BATCH_SIZE));
    setActiveTab('audio');
    setPendingScrollIndex(index);
    // setActiveTab writes a store; it is stable for this course.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [audioTracks, course.id]);

  useEffect(() => {
    if (pendingScrollIndex === null) return;
    const row = document.getElementById(`episode-${pendingScrollIndex}`);
    if (!row) {
      // Not rendered yet: grow the batch until it is (the request may have
      // come from the home card for an episode past the first 100).
      const position = filteredAudioTracks.findIndex((t) => t.index === pendingScrollIndex);
      if (position >= visibleCount) {
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setVisibleCount(Math.ceil((position + 1) / EPISODE_BATCH_SIZE) * EPISODE_BATCH_SIZE);
      }
      return;
    }
    row.scrollIntoView({ block: 'center', behavior: 'smooth' });
    row.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
    // Clears the one-shot request after the DOM work it asked for.
    setPendingScrollIndex(null);
  }, [pendingScrollIndex, visibleCount, activeTab, filteredAudioTracks]);

  // The player's course link: reveal the playing episode once the list exists
  // (the course may have just been opened, so the list can still be loading).
  const handledFocusTokenRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (focusPlayingToken === undefined || focusPlayingToken === handledFocusTokenRef.current) return;
    if (!jumpTarget) return;
    handledFocusTokenRef.current = focusPlayingToken;
    // A one-shot response to an outside request (the token), like the
    // autoplay request above; the ref keeps it from repeating.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    revealEpisode(jumpTarget.index);
  }, [focusPlayingToken, jumpTarget, revealEpisode]);

  // A shared episode link: show that episode once the list has loaded.
  useEffect(() => {
    if (!focusEpisode || audioTracks.length === 0) return;
    const target = audioTracks.find((t) => t.index === focusEpisode - 1);
    onFocusEpisodeConsumed?.();
    if (!target) return;
    // A one-shot response to the link, consumed above.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    revealEpisode(target.index);
  }, [focusEpisode, audioTracks, revealEpisode, onFocusEpisodeConsumed]);

  const loadMoreRef = useRef<HTMLLIElement | null>(null);
  const loadMore = useCallback(() => {
    setVisibleCount((n) => n + EPISODE_BATCH_SIZE);
  }, []);

  // Grow the list as the sentinel scrolls into view, so the reader never has to
  // press anything; the button stays for keyboard users, who cannot scroll a
  // sentinel into view.
  useEffect(() => {
    const node = loadMoreRef.current;
    if (!node || !hasMoreEpisodes) return;
    if (typeof IntersectionObserver === 'undefined') return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) loadMore();
      },
      // Start a screen early so the next batch is ready before it is reached.
      { rootMargin: '600px 0px' }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasMoreEpisodes, loadMore, visibleCount]);

  /** The episode list, shown alone or beside the handout. */
  const audioTabElement = (
    <AudioTab
      courseTitle={course.name}
      playCounts={playCounts}
      offlineSet={offlineSet}
      tracks={audioTracks}
      filteredTracks={filteredAudioTracks}
      visibleTracks={visibleAudioTracks}
      availableVolumes={availableVolumes}
      selectedVolume={selectedVolume}
      onSelectVolume={setSelectedVolume}
      episodeSearch={episodeSearch}
      onSearchChange={setEpisodeSearch}
      isLoading={isLoadingAudio}
      error={audioError}
      onRetry={retryLoad}
      autoRetry={audioAutoRetry}
      currentFilename={
        currentTrack?.courseId === course.id ? currentTrack.filename : null
      }
      isPlaying={isPlaying}
      progress={episodeProgress}
      completed={episodeCompleted}
      jumpTarget={jumpTarget}
      onJump={() => jumpTarget && revealEpisode(jumpTarget.index)}
      onClearFilters={() => {
        setSelectedVolume('all');
        setEpisodeSearch('');
      }}
      onPlay={(track) => {
        // The episode already in the player pauses or resumes; it used
        // to reload from the last save, up to 5 seconds back.
        if (
          currentTrack?.courseId === course.id &&
          currentTrack.filename === (track.displayName || track.filename)
        ) {
          togglePlay();
          return;
        }
        playTrack(
          course.name,
          course.id,
          audioTracks.map((t) => ({
            filename: t.displayName || t.filename,
            url: t.url,
            proxyUrl: t.proxyUrl,
            index: t.index
          })),
          track.index
        );
      }}
      hasMore={hasMoreEpisodes}
      onLoadMore={loadMore}
      loadMoreRef={loadMoreRef}
    />
  );

  return (
    <div className="course-detail-pane">
      {/* Course Top Title & Information Card */}
      <div className="shadow-card course-header-card">
        <div className="course-header-top-row">
          <div className="breadcrumb">
            <span
              className="breadcrumb-home"
              onClick={onGoHome}
              role="button"
              tabIndex={0}
              title="點擊回到玅境法軒首頁"
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onGoHome?.();
                }
              }}
            >
              玅境法軒
            </span>
            {/* On phones only 玅境法軒 / sub-menu remains: the course name is
                the heading right below, and the full trail wrapped to 3 lines. */}
            <span className="bc-main" aria-hidden="true">/</span>
            <span className="bc-main">{course.main_menu_title}</span>
            <span aria-hidden="true">/</span>
            <span>{course.sub_menu_title}</span>
            <span className="bc-current" aria-hidden="true">/</span>
            <span className="current bc-current">{course.name}</span>
          </div>

          <div className="course-header-actions">
            {onToggleFavorite && (
              <button
                className={`course-favorite-btn ${isFavorite ? 'active' : ''}`}
                onClick={onToggleFavorite}
                title={isFavorite ? '從「我的收藏」移除本課程' : '加入「我的收藏」快速回訪'}
                aria-pressed={Boolean(isFavorite)}
              >
                <Icon name={isFavorite ? 'star-filled' : 'star'} size={1} />
                {isFavorite ? '已收藏' : '收藏'}
              </button>
            )}
            {onToggleZenMode && (
              <button
                className={`zen-focus-toggle-btn ${isZenMode ? 'active' : ''}`}
                onClick={onToggleZenMode}
                title={isZenMode ? '退出禪境專注模式 (Esc)' : '一鍵開啟禪境專注模式 (全螢幕研經聽法)'}
              >
                <Icon name={isZenMode ? 'close' : 'expand'} size={1} />
                {isZenMode ? '退出專注 (Esc)' : '禪境專注'}
              </button>
            )}
          </div>
        </div>

        {/* Focus target when a course opens, so screen readers announce it. */}
        <h1 className="course-title" id="course-title" tabIndex={-1}>{course.name}</h1>

        <p className="course-guide">
          <span className={`course-level level-${guide.level}`} title={guide.levelNote}>
            建議程度：{guide.level}
          </span>
          {guide.pathNote && <span className="course-guide-path">{guide.pathNote}</span>}
          {guide.text && <span className="course-guide-text">{guide.text}</span>}
        </p>

        <div className="course-meta-tags">
          <span className="meta-tag teacher">主講：玅境長老</span>
          <span className="meta-tag venue">地點：{course.location || '法雲寺'}</span>
          <span className="meta-tag time">日期：{course.time || '典藏'}</span>
          {/* Once discovery finishes, the discovered count is the truth: the
              catalog's total_episodes can be stale (478 vs 969 for 本地分),
              and the audio tab already shows the discovered number. */}
          <span className="meta-tag episodes">
            音訊集數：{audioTracks.length || course.total_episodes || 0} 集
          </span>
          {hasVideo && (
            <span className="meta-tag video-badge-tag">有影音講記</span>
          )}
          {course.pdfs && course.pdfs.length > 0 && (
            <span className="meta-tag pdf-badge">{course.pdfs.length} 份講義</span>
          )}
        </div>

        {/* v3.0.7: phones show the same facts as one quiet line instead of
            two rows of chips, so the tabs and the episode list come up sooner. */}
        <p className="course-meta-line">
          {[
            `建議程度：${guide.level}`,
            course.location || '法雲寺',
            course.time || '典藏',
            `${audioTracks.length || course.total_episodes || 0} 集`,
            hasVideo ? '有影音' : '',
            course.pdfs && course.pdfs.length > 0 ? `${course.pdfs.length} 份講義` : ''
          ]
            .filter(Boolean)
            .join(' · ')}
        </p>

        {series && (
          <nav className="course-series-nav" aria-label="系列課程">
            <span className="course-series-label">
              系列《{series.title}》第 {series.position + 1} / {series.total} 部
            </span>
            {series.prev && onOpenCourse && (
              <button
                type="button"
                className="course-series-link"
                onClick={() => onOpenCourse(series.prev as CourseItem)}
                title={series.prev.name}
              >
                ‹ 上一部
              </button>
            )}
            {series.next && onOpenCourse && (
              <button
                type="button"
                className="course-series-link"
                onClick={() => onOpenCourse(series.next as CourseItem)}
                title={series.next.name}
              >
                下一部 ›
              </button>
            )}
          </nav>
        )}

        {/* Course progress and the one-tap next step. */}
        {!isLoadingAudio && !audioError && courseSummary.total > 0 && (
          <div className="course-progress-card" role="group" aria-label="本課程學習進度">
            <div className="course-progress-info">
              <span className="course-progress-count">
                {nowPlaying
                  ? `${nowPlaying.playing ? '正在聽' : '暫停於'}第 ${nowPlaying.index + 1} 集・已聽完 ${courseSummary.finished} / ${courseSummary.total} 集`
                  : courseSummary.allDone
                  ? `✓ 全部 ${courseSummary.total} 集已聽完`
                  : courseSummary.untouched
                    ? `共 ${courseSummary.total} 集，尚未開始`
                    : `已聽完 ${courseSummary.finished} / ${courseSummary.total} 集`}
              </span>
              {(!courseSummary.untouched || nowPlaying) && (
                <span className="course-progress-percent">{courseSummary.percent}%</span>
              )}
              <div
                className="course-progress-bar"
                role="progressbar"
                aria-label="已聽完的比例"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={courseSummary.percent}
              >
                <span style={{ width: `${courseSummary.percent}%` }} />
              </div>
            </div>
            <div className="course-progress-actions">
              {nowPlaying ? (
                <button
                  type="button"
                  className="home-action-btn primary"
                  onClick={togglePlay}
                  aria-label={nowPlaying.playing ? `暫停第 ${nowPlaying.index + 1} 集` : `繼續播放第 ${nowPlaying.index + 1} 集`}
                >
                  <Icon name={nowPlaying.playing ? 'pause' : 'play'} size={1} />
                  {nowPlaying.playing ? '暫停' : `繼續第 ${nowPlaying.index + 1} 集`}
                </button>
              ) : courseSummary.next ? (
                <button
                  type="button"
                  className="home-action-btn primary"
                  onClick={() => {
                    if (!courseSummary.next) return;
                    trackEvent('resume_course');
                    startEpisode(courseSummary.next.index, courseSummary.next.position);
                  }}
                >
                  <Icon name="play" size={1} />
                  {courseSummary.next.reason === 'resume'
                    ? `接續第 ${courseSummary.next.index + 1} 集（${formatClock(courseSummary.next.position)}）`
                    : courseSummary.next.reason === 'next'
                      ? `繼續第 ${courseSummary.next.index + 1} 集`
                      : '從第 1 集開始'}
                </button>
              ) : (
                <>
                {series?.next && onStartCourse && (
                  <button
                    type="button"
                    className="home-action-btn primary"
                    onClick={() => {
                      trackEvent('series_next');
                      onStartCourse(series.next as CourseItem);
                    }}
                    title={series.next.name}
                  >
                    <Icon name="play" size={1} /> 下一部：{series.next.name}
                  </button>
                )}
                <button
                  type="button"
                  className="home-action-btn secondary"
                  onClick={() => startEpisode(audioTracks[0]?.index ?? 0, 0)}
                  title="從第 1 集重新聽一遍"
                >
                  <Icon name="rotate-ccw" size={1} /> 從第 1 集複習
                </button>
                </>
              )}
              {offlineStatus?.courseId === course.id ? (
                <span className="course-offline-status" role="status">{offlineStatus.text}</span>
              ) : upcomingSaved ? (
                <span className="course-offline-status"><Icon name="check" size={1} /> 接下來 {upcomingTracks.length} 集已可離線收聽</span>
              ) : (
                upcomingTracks.length > 0 &&
                canSaveOffline &&
                // Not before the reader has started: 「從第 1 集開始」 is the one step that matters then.
                (!courseSummary.untouched || nowPlaying) && (
                  <button
                    type="button"
                    className="home-action-btn quiet"
                    onClick={() => void handleSaveOffline()}
                    title="存到這台裝置，沒有網路（例如通勤、山上）也能聽"
                  >
                    <Icon name="download" size={1} /> 下載接下來 {upcomingTracks.length} 集
                  </button>
                )
              )}
            </div>
          </div>
        )}
      </div>

      {/* Primary Content Area: Tabs + Display Panes */}
      <div className="shadow-card content-card">
        <div
          className="tab-navigation"
          role="tablist"
          aria-label="課程內容"
          onKeyDown={handleTabListKeyDown}
        >
          <button
            className={`tab-btn ${primaryTab === 'audio' ? 'active' : ''}`}
            role="tab"
            aria-selected={primaryTab === 'audio'}
            onClick={() => handleTabClick('audio')}
            id="course-tab-audio"
            aria-controls="course-tabpanel"
            tabIndex={primaryTab === 'audio' ? 0 : -1}
          >
            <Icon name="audio" />
            <span className="tab-label">音訊</span>
            <span className="tab-count">{audioTracks.length || course.total_episodes || 0}</span>
          </button>
          {hasVideo && (
            <button
              className={`tab-btn ${primaryTab === 'video' ? 'active' : ''}`}
              role="tab"
              aria-selected={primaryTab === 'video'}
              onClick={() => handleTabClick('video')}
              id="course-tab-video"
              aria-controls="course-tabpanel"
              tabIndex={primaryTab === 'video' ? 0 : -1}
            >
              {/* Distinguish "still loading" from "loaded with 0 results": the
                  old `length || '載入中'` labelled a finished-but-empty list as
                  loading forever (e.g. after an upstream 502). */}
              <Icon name="video" />
              <span className="tab-label">影音</span>
              <span className="tab-count">{isLoadingVideo ? '載入中' : videoTracks.length}</span>
            </button>
          )}
          <button
            className={`tab-btn ${primaryTab === 'pdf' ? 'active' : ''}`}
            role="tab"
            aria-selected={primaryTab === 'pdf'}
            onClick={() => handleTabClick('pdf')}
            id="course-tab-pdf"
            aria-controls="course-tabpanel"
            tabIndex={primaryTab === 'pdf' ? 0 : -1}
          >
            <Icon name="document" />
            <span className="tab-label">講義</span>
            <span className="tab-count">{pdfTracks.length}</span>
          </button>
          <button
            className={`tab-btn ${primaryTab === 'notes' ? 'active' : ''}`}
            role="tab"
            aria-selected={primaryTab === 'notes'}
            onClick={() => handleTabClick('notes')}
            id="course-tab-notes"
            aria-controls="course-tabpanel"
            tabIndex={primaryTab === 'notes' ? 0 : -1}
          >
            <Icon name="notes" />
            <span className="tab-label">筆記</span>
            {noteCount > 0 && <span className="tab-count">{noteCount}</span>}
          </button>
          <button
            className={`tab-btn ${primaryTab === 'info' ? 'active' : ''}`}
            role="tab"
            aria-selected={primaryTab === 'info'}
            onClick={() => handleTabClick('info')}
            id="course-tab-info"
            aria-controls="course-tabpanel"
            tabIndex={primaryTab === 'info' ? 0 : -1}
          >
            <Icon name="info" />
            <span className="tab-label">資訊</span>
          </button>
        </div>

        <div
          className="tab-content-pane"
          role="tabpanel"
          id="course-tabpanel"
          aria-labelledby={`course-tab-${primaryTab}`}
        >
          {/* 閱讀方式: the handout alone, or side by side with the audio or the
              video. These were two extra top-level tabs. */}
          {primaryTab === 'pdf' && (hasStudyView || hasSplitView) && (
            <div className="reading-mode-control" role="radiogroup" aria-label="閱讀方式">
              {([
                ['pdf', '只看講義', true],
                ['study', '邊聽邊讀', hasStudyView],
                ['split', '影片對照', hasSplitView]
              ] as const)
                .filter(([, , available]) => available)
                .map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    role="radio"
                    aria-checked={activeTab === mode}
                    className={`reading-mode-btn ${activeTab === mode ? 'active' : ''}`}
                    onClick={() => handleTabClick(mode)}
                  >
                    <Icon name={mode === 'pdf' ? 'document' : mode === 'study' ? 'audio' : 'split'} size={1} />
                    {label}
                  </button>
                ))}
            </div>
          )}
          {/* 1. Audio Track List Tab */}
          {activeTab === 'audio' && audioTabElement}

          {/* 2. Video Player Tab */}
          {activeTab === 'video' && (
            <div className="video-tab-content">
              {isLoadingVideo ? (
                <div className="loading-state">
                  <span className="loading-spinner"><Icon name="video" /></span>
                  <p>正在載入影音講記清單...</p>
                </div>
              ) : videoError ? (
                <ListErrorState message={videoError} onRetry={retryLoad} autoRetry={videoAutoRetry} />
              ) : (
                <VideoPlayer
                  tracks={videoTracks}
                  currentTrackIndex={safeVideoIndex}
                  onTrackChange={handleVideoSelect}
                  courseTitle={course.name}
                  onTrackEnded={handleVideoEnded}
                  finishedKeys={watchedVideos}
                />
              )}
            </div>
          )}

          {/* 3. PDF Notes Viewer Tab */}
          {activeTab === 'pdf' && (
            <div className="pdf-tab-content">
              {isLoadingPdf ? (
                <div className="loading-state">
                  <span className="loading-spinner"><Icon name="document" /></span>
                  <p>正在載入講義 PDF 清單...</p>
                </div>
              ) : pdfError ? (
                <ListErrorState message={pdfError} onRetry={retryLoad} autoRetry={pdfAutoRetry} />
              ) : (
                <PdfViewer
                  pdfs={pdfTracks}
                  courseTitle={course.name}
                  followIndex={followPdfIndex}
                  followEpisode={followEpisode}
                />
              )}
            </div>
          )}

          {/* 3b. Study view: episode list + the handout that follows it */}
          {activeTab === 'study' && (
            <div className="split-view-container study-view" ref={splitContainerRef}>
              <div className="split-left-pane" style={{ flex: `0 0 ${splitRatio}%` }}>
                <h3 className="split-pane-title">音訊</h3>
                {audioTabElement}
              </div>
              <div
                className="split-resizer"
                onMouseDown={handleSplitMouseDown}
                title="左右拖曳調整雙欄比例"
              >
                <span className="split-resizer-knob" />
              </div>
              <div className="split-right-pane" style={{ flex: 1 }}>
                <h3 className="split-pane-title">講義</h3>
                {isLoadingPdf ? (
                  <div className="loading-state">
                    <span className="loading-spinner"><Icon name="document" /></span>
                    <p>正在載入講義 PDF 清單...</p>
                  </div>
                ) : (
                  <PdfViewer
                    pdfs={pdfTracks}
                    courseTitle={course.name}
                    followIndex={followPdfIndex}
                    followEpisode={followEpisode}
                  />
                )}
              </div>
            </div>
          )}

          {/* 4. Split View: Video + PDF Side-by-Side with Draggable Resizer */}
          {activeTab === 'split' && (
            <div className="split-view-container" ref={splitContainerRef}>
              <div className="split-left-pane" style={{ flex: `0 0 ${splitRatio}%` }}>
                <h3 className="split-pane-title">影音</h3>
                <VideoPlayer
                  tracks={videoTracks}
                  currentTrackIndex={safeVideoIndex}
                  onTrackChange={handleVideoSelect}
                  courseTitle={course.name}
                  onTrackEnded={handleVideoEnded}
                  finishedKeys={watchedVideos}
                />
              </div>
              <div
                className="split-resizer"
                onMouseDown={handleSplitMouseDown}
                title="左右拖曳調整雙欄比例"
              >
                <span className="split-resizer-knob" />
              </div>
              <div className="split-right-pane" style={{ flex: 1 }}>
                <h3 className="split-pane-title">講義</h3>
                <PdfViewer pdfs={pdfTracks} courseTitle={course.name} />
              </div>
            </div>
          )}

          {activeTab === 'notes' && (
            <NotesTab
              courseId={course.id}
              courseName={course.name}
              onPlayAt={(episodeIndex, episodeKey, seconds) => {
                const byKey = audioTracks.find((t) => (t.displayName || t.filename) === episodeKey);
                startEpisode(byKey ? byKey.index : episodeIndex, seconds);
              }}
            />
          )}

          {/* 5. Course Archive Info Tab */}
          {activeTab === 'info' && (
            <div className="info-tab-content">
              <div className="info-card">
                <h3>課程資料</h3>
                <div className="info-grid">
                  <div className="info-item">
                    <span className="info-label">主講法師</span>
                    <span className="info-value">玅境長老</span>
                  </div>
                  <div className="info-item">
                    <span className="info-label">講述地點</span>
                    <span className="info-value">{course.location || '法雲寺'}</span>
                  </div>
                  <div className="info-item">
                    <span className="info-label">講述日期</span>
                    <span className="info-value">{course.time || '典藏'}</span>
                  </div>
                  <div className="info-item">
                    <span className="info-label">音訊總集數</span>
                    <span className="info-value">{audioTracks.length || course.total_episodes || 0} 集</span>
                  </div>
                  <div className="info-item">
                    <span className="info-label">分類目錄</span>
                    {/* v3.0.7: each level opens its directory page; no emoji arrow. */}
                    <span className="info-value info-path">
                      {onOpenDirectory ? (
                        <button
                          type="button"
                          className="info-path-link"
                          onClick={() => onOpenDirectory({ main: course.main_menu }, 'all')}
                        >
                          {course.main_menu_title}
                        </button>
                      ) : (
                        course.main_menu_title
                      )}
                      <Icon name="chevron-right" size={1} />
                      {onOpenDirectory ? (
                        <button
                          type="button"
                          className="info-path-link"
                          onClick={() => onOpenDirectory({ main: course.main_menu, sub: course.sub_menu }, 'all')}
                        >
                          {course.sub_menu_title}
                        </button>
                      ) : (
                        course.sub_menu_title
                      )}
                    </span>
                  </div>
                </div>

                {/* Upstream folder paths are maintenance detail, not something a
                    listener needs; folded away instead of listed with the
                    course facts. */}
                <details className="info-tech-details">
                  <summary>技術資訊（典藏資料夾路徑）</summary>
                  <div className="info-grid">
                    <div className="info-item">
                      <span className="info-label">音訊資料夾路徑</span>
                      <span className="info-code">{course.audio_path || '無'}</span>
                    </div>
                    {course.video_path && (
                      <div className="info-item">
                        <span className="info-label">影音資料夾路徑</span>
                        <span className="info-code">{course.video_path}</span>
                      </div>
                    )}
                  </div>
                </details>

                {course.comment && (
                  <div className="comment-box">
                    <h4>典藏說明備註</h4>
                    <p>{course.comment}</p>
                  </div>
                )}

                {/* Official Copyright & Archive Provenance Card */}
                <div className="copyright-info-card">
                  <div className="copyright-card-header">
                    <span className="copyright-icon"><Icon name="info" /></span>
                    <h4 className="copyright-title">著作權與典藏來源聲明 (Copyright Declaration)</h4>
                  </div>
                  <div className="copyright-card-body">
                    <p className="copyright-text">
                      本課程《<strong>{course.name}</strong>》所收錄之所有經論講述錄音、MP3音訊、影音講記檔及PDF筆記講義，其智慧財產權與著作權<strong>均屬 法雲資訊網 (<a href="https://www.fayun.org" target="_blank" rel="noopener noreferrer" className="copyright-link">fayun.org</a>) 及相關著作權人所有</strong>。
                    </p>
                    <div className="copyright-terms">
                      <div className="term-item">
                        <span className="term-icon"><Icon name="lotus" /></span>
                        <div className="term-content">
                          <strong>弘法非營利宗旨</strong>
                          <p>本平台純為佛教學人便利研習玅境長老宣說法音之學修工具，完全無償免費流通弘揚正法。</p>
                        </div>
                      </div>
                      <div className="term-item">
                        <span className="term-icon"><Icon name="close" /></span>
                        <div className="term-content">
                          <strong>嚴禁商業使用</strong>
                          <p>未獲法雲資訊網或原始機構合法書面授權，任何團體或個人均不得將本站媒體資料用於營利、販售、付費課程或商業轉載。</p>
                        </div>
                      </div>
                      <div className="term-item">
                        <span className="term-icon"><Icon name="globe" /></span>
                        <div className="term-content">
                          <strong>官方原創出處</strong>
                          <p>完整原始典藏與更多開示文庫，請造訪官方網站：<a href="https://www.fayun.org" target="_blank" rel="noopener noreferrer" className="copyright-link">https://www.fayun.org</a></p>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Footer: the next step, related lectures and ways to keep studying. */}
      {!isZenMode && courses && courses.length > 0 && (
        <CourseFooter
          course={course}
          courses={courses}
          series={series ?? null}
          summary={!isLoadingAudio && !audioError && courseSummary.total > 0 ? courseSummary : null}
          nowPlaying={nowPlaying}
          onTogglePlay={togglePlay}
          noteCount={noteCount}
          catalogNews={catalogNews ?? null}
          onContinue={() => {
            if (courseSummary.next) startEpisode(courseSummary.next.index, courseSummary.next.position);
          }}
          onReview={() => startEpisode(audioTracks[0]?.index ?? 0, 0)}
          onOpenNotes={() => {
            handleTabClick('notes');
            requestAnimationFrame(() =>
              document.querySelector('.content-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
            );
          }}
          onOpenCourse={onOpenCourse}
          onStartCourse={onStartCourse}
          onOpenDirectory={onOpenDirectory}
          onGoHome={onGoHome}
        />
      )}
    </div>
  );
}
