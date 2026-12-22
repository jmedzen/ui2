'use client';

import React, { useState, useEffect, useCallback, useRef, useMemo, useSyncExternalStore } from 'react';
import { CourseItem, ThemeType } from '@/types/course';
import { AudioProvider, useAudio } from '@/context/AudioContext';
import TreeNav from '@/components/TreeNav';
import Icon from '@/components/Icon';
import CourseDetail, { type AutoPlayRequest, type SeriesPlacement } from '@/components/CourseDetail';
import { buildSeriesIndex, nextInSeries, type SeriesIndex } from '@/lib/courseSeries';
import HomePortal from '@/components/HomePortal';
import DirectoryView from '@/components/DirectoryView';
import {
  buildDirectoryListing,
  buildDirPath,
  dirFromPathname,
  type DirKey,
  type DirMediaFilter
} from '@/lib/catalogDirectory';
import GlobalAudioPlayer from '@/components/GlobalAudioPlayer';
import { reservesAudioBarSpace } from '@/lib/audioBarVisibility';
import SettingsModal from '@/components/SettingsModal';
import initialDb from '@/data/courses_db.json';
import {
  DEFAULT_THEME_PREFERENCE,
  parseThemePreference,
  parseLightPick,
  parseDarkPick,
  DEFAULT_LIGHT_PICK,
  DEFAULT_DARK_PICK,
  resolveTheme,
  systemPrefersDark,
  isDarkTheme as prefersDarkTheme,
  type ThemePreference
} from '@/lib/themePreference';
import {
  saveFavorites,
  toggleFavorite,
  isFavorite,
  subscribeFavorites,
  getFavoritesSnapshot,
  getFavoritesServerSnapshot,
  type FavoriteRecord
} from '@/lib/playbackStore';
import { buildCoursePath, currentCatalogLocation, isCoursePath, type CatalogLocation } from '@/lib/catalogUrl';
import { createStringStore } from '@/lib/stringStore';
import SidebarResizer from '@/components/SidebarResizer';
import { SIDEBAR_WIDTH_KEY, parseSidebarWidth, clampSidebarWidth } from '@/lib/sidebarWidth';
import { pushRecentCourse } from '@/lib/recentCourses';
import { useServiceWorker } from '@/lib/useServiceWorker';
import { useAutoUpdate } from '@/lib/useAutoUpdate';
import { useOverlayHistory, isOverlayHistoryEntry } from '@/lib/useOverlayHistory';
import { useScrollLock } from '@/lib/useCompactLayout';
import MobileTabBar from '@/components/MobileTabBar';
import { useScrolledPastTitle } from '@/lib/useScrolledPastTitle';
import { trackDailyVisit, trackEvent } from '@/lib/usageStats';
import { useAutoSync } from '@/lib/useAutoSync';
import { parseCatalogNews, sameCatalogNews, type CatalogNews } from '@/lib/recentUpdates';

const THEME_STORAGE_KEY = 'fayun_theme';
const FONT_SIZE_PX_STORAGE_KEY = 'fayun_font_size_px';

const MIN_FONT_SIZE_PX = 12;
const MAX_FONT_SIZE_PX = 32;
const DEFAULT_FONT_SIZE_PX = 16;

/**
 * Browser-preference stores.
 *
 * These live at module scope so the sidebar, the settings modal and the player
 * all read the same value. Restoring them in a mount effect and then mirroring
 * them into `useState` was the pattern the hooks rules reject (a second render
 * before the first paint, and two sources of truth that could disagree); these
 * stores make storage itself the single source.
 */
const themeStore = createStringStore<ThemePreference>({
  key: THEME_STORAGE_KEY,
  fallback: DEFAULT_THEME_PREFERENCE,
  // A retired theme name is upgraded to its successor; any other unknown value
  // falls back to the default rather than rendering `.app-root` with no palette.
  parse: parseThemePreference,
  serialize: (value) => value
});

/** The palettes 跟隨系統 uses by day and by night. */
const lightPickStore = createStringStore<ThemeType>({
  key: 'fayun_theme_light',
  fallback: DEFAULT_LIGHT_PICK,
  parse: parseLightPick,
  serialize: (value) => value
});

const darkPickStore = createStringStore<ThemeType>({
  key: 'fayun_theme_dark',
  fallback: DEFAULT_DARK_PICK,
  parse: parseDarkPick,
  serialize: (value) => value
});

/**
 * The OS appearance as an external store. The server snapshot is "dark" and
 * React renders hydration with it, then re-renders with the real value, so a
 * reader on a light device never hits a class mismatch now that the default
 * preference is 跟隨系統.
 */
const COLOR_SCHEME_QUERY = '(prefers-color-scheme: dark)';
function subscribeColorScheme(onChange: () => void) {
  if (typeof window === 'undefined' || !window.matchMedia) return () => {};
  let media: MediaQueryList;
  try {
    media = window.matchMedia(COLOR_SCHEME_QUERY);
  } catch {
    return () => {};
  }
  if (typeof media.addEventListener === 'function') {
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }
  // Safari < 14 only exposes the deprecated listener API.
  media.addListener(onChange);
  return () => media.removeListener(onChange);
}

const fontSizeStore = createStringStore<number>({
  key: FONT_SIZE_PX_STORAGE_KEY,
  fallback: DEFAULT_FONT_SIZE_PX,
  parse: (raw) => {
    const parsed = parseInt(raw, 10);
    return !isNaN(parsed) && parsed >= MIN_FONT_SIZE_PX && parsed <= MAX_FONT_SIZE_PX
      ? parsed
      : DEFAULT_FONT_SIZE_PX;
  },
  serialize: (value) =>
    String(Math.min(MAX_FONT_SIZE_PX, Math.max(MIN_FONT_SIZE_PX, Math.round(value))))
});

/**
 * Desktop sidebar width chosen by dragging its right edge. 0 means the reader
 * never chose one: CSS then sizes it to the window (v3.0.7), so a 1024 px
 * screen is not 37% sidebar.
 */
const sidebarWidthStore = createStringStore<number>({
  key: SIDEBAR_WIDTH_KEY,
  fallback: 0,
  parse: parseSidebarWidth,
  serialize: (value) => String(clampSidebarWidth(value))
});

/**
 * Cheap "did this course actually change?" check.
 *
 * Used to keep the previously selected course object when a refreshed payload
 * is equivalent, so `CourseDetail`'s effect (which depends on the `course`
 * object) does not re-run its discovery requests for no reason. Compares by
 * value at one level, with `pdfs` compared by length plus each entry's
 * url/filename, which is what the UI actually renders. Returns false on any
 * shape difference so a genuinely changed course is never masked.
 */
function shallowEqualCourse(a: CourseItem, b: CourseItem): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  const ra = a as unknown as Record<string, unknown>;
  const rb = b as unknown as Record<string, unknown>;
  for (const key of keys) {
    if (key === 'pdfs') continue;
    if (ra[key] !== rb[key]) {
      return false;
    }
  }
  const ap = a.pdfs || [];
  const bp = b.pdfs || [];
  if (ap.length !== bp.length) return false;
  for (let i = 0; i < ap.length; i++) {
    if (ap[i]?.url !== bp[i]?.url || ap[i]?.filename !== bp[i]?.filename) return false;
  }
  return true;
}

interface MainLayoutProps {
  isMobileSidebarOpen: boolean;
  /** Opened from the tab bar's 搜尋: the drawer shows the search and its results only. */
  isDrawerSearch?: boolean;
  setIsMobileSidebarOpen: (open: boolean) => void;
  courses: CourseItem[];
  selectedCourse: CourseItem | null;
  handleSelectCourse: (course: CourseItem) => void;
  theme: ThemeType;
  setIsSettingsOpen: (open: boolean) => void;
  isLoading: boolean;
  error: string | null;
  onRetryLoad: () => void;
  isZenMode: boolean;
  setIsZenMode: React.Dispatch<React.SetStateAction<boolean>>;
  isMobileViewport: boolean;
  onGoHome: () => void;
  favorites: FavoriteRecord[];
  onToggleFavorite: (course: CourseItem) => void;
  /** Opens a course and starts the named episode at a position. */
  onResume: (course: CourseItem, filename: string, position: number, next?: boolean) => void;
  autoPlayRequest: AutoPlayRequest | null;
  onAutoPlayConsumed: () => void;
  focusPlayingToken: number;
  focusEpisode: number | null;
  onFocusEpisodeConsumed: () => void;
  seriesIndex: SeriesIndex;
  /** Opens a course and starts its first episode. */
  onStartCourse: (course: CourseItem) => void;
  /** The last episode of a course ended with nothing left in its list. */
  onCourseEnded: (courseId: number) => void;
  /** 「最近更新」 and the last scan time, from the catalog header. */
  catalogNews: CatalogNews;
  /** The directory page on screen (no course open), if any. */
  selectedDir: SelectedDir | null;
  onOpenDirectory: (dir: DirKey, filter: DirMediaFilter) => void;
  /** The address names a course the catalog does not have (or not yet). */
  missingCourse: 'checking' | 'missing' | null;
}

interface SelectedDir {
  key: DirKey;
  filter: DirMediaFilter;
}

/** Placement of a course in its series, for the course header. */
function seriesPlacementFor(index: SeriesIndex, courseId: number): SeriesPlacement | null {
  const entry = index.byCourse.get(courseId);
  if (!entry) return null;
  const list = entry.series.courses;
  return {
    title: entry.series.title,
    position: entry.position,
    total: list.length,
    prev: list[entry.position - 1] ?? null,
    next: list[entry.position + 1] ?? null
  };
}

function MainLayout({
  isMobileSidebarOpen,
  isDrawerSearch = false,
  setIsMobileSidebarOpen,
  courses,
  selectedCourse,
  handleSelectCourse,
  theme,
  setIsSettingsOpen,
  isLoading,
  error,
  onRetryLoad,
  isZenMode,
  setIsZenMode,
  isMobileViewport,
  onGoHome,
  favorites,
  onToggleFavorite,
  onResume,
  autoPlayRequest,
  onAutoPlayConsumed,
  focusPlayingToken,
  focusEpisode,
  onFocusEpisodeConsumed,
  seriesIndex,
  onStartCourse,
  onCourseEnded,
  catalogNews,
  selectedDir,
  onOpenDirectory,
  missingCourse
}: MainLayoutProps) {
  const { currentTrack, isExpanded, isPlaying, isVideoPlaying, setOnCourseEnded } = useAudio();
  // Idle tabs reload themselves once a new version is deployed (src/lib/autoUpdate.ts).
  useAutoUpdate(isPlaying, isVideoPlaying);
  useEffect(() => {
    setOnCourseEnded(onCourseEnded);
    return () => setOnCourseEnded(null);
  }, [setOnCourseEnded, onCourseEnded]);
  // A playing video hides the bar, so the space kept for it is released too.
  const hasExpandedPlayer = reservesAudioBarSpace(Boolean(currentTrack), isExpanded, isVideoPlaying);

  const sidebarWidth = useSyncExternalStore(
    sidebarWidthStore.subscribe,
    sidebarWidthStore.getSnapshot,
    sidebarWidthStore.getServerSnapshot
  );
  const sidebarRef = useRef<HTMLDivElement | null>(null);

  return (
    <div
      className={`layout-wrapper ${hasExpandedPlayer ? 'player-expanded' : 'player-collapsed'} ${isZenMode ? 'zen-focus-mode' : ''} ${isMobileViewport ? 'is-mobile-screen' : ''}`}
      style={sidebarWidth > 0 ? ({ '--sidebar-width': `${sidebarWidth}px` } as React.CSSProperties) : undefined}
    >
      {/* Left Sidebar Tree Navigation */}
      {/* On phones the closed drawer sits off screen: `inert` keeps Tab and
          screen readers out of it. When it opens, focus moves into it. */}
      <div
        ref={sidebarRef}
        className={`sidebar-wrapper ${isMobileSidebarOpen ? 'mobile-open' : ''} ${isMobileSidebarOpen && isDrawerSearch ? 'drawer-search' : ''}`}
        id="course-drawer"
        tabIndex={-1}
        aria-label="課程目錄"
        inert={isMobileViewport && !isMobileSidebarOpen}
      >
        <TreeNav
          courses={courses}
          selectedCourse={selectedCourse}
          onSelectCourse={handleSelectCourse}
          theme={theme}
          onOpenSettings={() => setIsSettingsOpen(true)}
          onGoHome={onGoHome}
          favorites={favorites}
          onToggleFavorite={onToggleFavorite}
          onOpenDirectory={onOpenDirectory}
        />
      </div>

      {/* Desktop only: drag the sidebar's right edge to resize it. */}
      {!isMobileViewport && !isZenMode && (
        <SidebarResizer
          width={sidebarWidth}
          onChange={sidebarWidthStore.set}
          getSidebar={() => sidebarRef.current}
        />
      )}

      {/* Mobile Backdrop Overlay */}
      {isMobileSidebarOpen && (
        <div
          className="mobile-backdrop"
          onClick={() => setIsMobileSidebarOpen(false)}
        />
      )}

      {/* Right Main Content Pane */}
      <div className="main-content-wrapper" id="main-content" tabIndex={-1}>
        {isLoading || (missingCourse === 'checking' && !selectedCourse) ? (
          <div className="global-loading">
            <span className="loading-spinner logo-seal" aria-hidden="true">玅</span>
            <p>正在載入玅境法軒典藏數據庫...</p>
          </div>
        ) : error ? (
          <div className="global-error" role="alert">
            <h3>載入錯誤</h3>
            <p>{error}</p>
            <button type="button" className="list-error-retry" onClick={onRetryLoad}>
              重新載入
            </button>
          </div>
        ) : selectedCourse ? (
          <CourseDetail
            course={selectedCourse}
            isZenMode={isZenMode}
            onToggleZenMode={() => setIsZenMode((prev) => !prev)}
            onGoHome={onGoHome}
            isFavorite={isFavorite(favorites, selectedCourse.id)}
            onToggleFavorite={() => onToggleFavorite(selectedCourse)}
            autoPlayRequest={autoPlayRequest}
            onAutoPlayConsumed={onAutoPlayConsumed}
            focusPlayingToken={focusPlayingToken}
            focusEpisode={focusEpisode}
            onFocusEpisodeConsumed={onFocusEpisodeConsumed}
            series={seriesPlacementFor(seriesIndex, selectedCourse.id)}
            onOpenCourse={handleSelectCourse}
            onStartCourse={onStartCourse}
            courses={courses}
            catalogNews={catalogNews}
            onOpenDirectory={onOpenDirectory}
          />
        ) : missingCourse ? (
          <div className="dir-page">
            <h1 className="dir-title" id="course-title" tabIndex={-1}>找不到這部課程</h1>
            <p className="dir-summary">這個連結的課程不存在，或已從典藏目錄移除。請從目錄或搜尋重新選擇。</p>
            <button type="button" className="home-action-btn primary" onClick={onGoHome}>
              回到首頁
            </button>
          </div>
        ) : selectedDir ? (
          <DirectoryView
            key={`${buildDirPath(selectedDir.key)}|${selectedDir.filter}`}
            courses={courses}
            dirKey={selectedDir.key}
            initialFilter={selectedDir.filter}
            onSelectCourse={handleSelectCourse}
            onOpenDirectory={onOpenDirectory}
            onGoHome={onGoHome}
          />
        ) : (
          <HomePortal
            courses={courses}
            onSelectCourse={handleSelectCourse}
            onOpenMobileMenu={() => setIsMobileSidebarOpen(true)}
            onResume={onResume}
            favorites={favorites}
            nextCourseFor={(id) => nextInSeries(seriesIndex, id)}
            onStartCourse={onStartCourse}
            catalogNews={catalogNews}
          />
        )}
      </div>
    </div>
  );
}

/** Left-edge band (px) where a rightward swipe opens the mobile drawer. */
const EDGE_SWIPE_MIN_X = 20;
const EDGE_SWIPE_MAX_X = 60;
/** Elements that scroll sideways themselves: a swipe on them is theirs. */
const SIDE_SCROLLERS =
  '.cf-cards, .course-meta-tags, .pdf-canvas-scroll, .tab-navigation, .split-view-container, input[type="range"], .speed-buttons-sm';

export default function Home() {
  // Registers the offline worker once the page has loaded (no-op in dev).
  const { isOfflineReady } = useServiceWorker();
  // Anonymous: counts this device once a day, nothing else (audit item 16).
  useEffect(() => {
    trackDailyVisit();
  }, []);
  // Cross-device sync, when the reader turned it on (audit item 7).
  useAutoSync();
  // Initialize state immediately from bundled JSON data for 0ms load time.
  // Wrapped in useMemo so its identity is stable: the bare `(x as [] ) || []`
  // expression produced a new array reference on every render, which made any
  // effect or callback depending on it re-run without anything actually
  // changing.
  const initialCourses: CourseItem[] = useMemo(
    () => (initialDb.courses as CourseItem[]) || [],
    []
  );

  const [courses, setCourses] = useState<CourseItem[]>(initialCourses);
  const [catalogNews, setCatalogNews] = useState<CatalogNews>(() => parseCatalogNews(initialDb));
  // Tracks whether the catalog has ever been populated, without making
  // `fetchCourses` depend on `courses`. Reading `courses.length` from the
  // callback closure made the callback's identity change whenever `setCourses`
  // ran, so the mount effect re-triggered itself (reproduced: it settled after
  // 1-2 fetches while the row count was stable, but looped while it alternated).
  const hasCoursesRef = useRef<boolean>(initialCourses.length > 0);
  const [selectedCourse, setSelectedCourse] = useState<CourseItem | null>(null);
  /** A directory page (/dir/…), shown when no course is open. */
  const [selectedDir, setSelectedDir] = useState<SelectedDir | null>(null);
  // The bundled catalog is available synchronously, so the view starts loaded.
  // Keep the loading flag meaningful for the refresh path instead of hardcoding
  // `false` at the end of fetchCourses (which made the loading UI unreachable).
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  /**
   * A /course/… address the catalog on this page cannot resolve. It used to
   * show the home page without a word (audit 2026-12-22, B4). The course may
   * be newer than the bundled catalog, so 「找不到」 waits for the first refresh.
   */
  const [unresolved, setUnresolved] = useState<CatalogLocation | null>(null);
  const [isCatalogChecked, setIsCatalogChecked] = useState<boolean>(false);

  const themePreference = useSyncExternalStore(
    themeStore.subscribe,
    themeStore.getSnapshot,
    themeStore.getServerSnapshot
  );
  const lightPick = useSyncExternalStore(lightPickStore.subscribe, lightPickStore.getSnapshot, lightPickStore.getServerSnapshot);
  const darkPick = useSyncExternalStore(darkPickStore.subscribe, darkPickStore.getSnapshot, darkPickStore.getServerSnapshot);
  /** True only when the OS reports a dark appearance; drives 跟隨系統. */
  const prefersDark = useSyncExternalStore(subscribeColorScheme, systemPrefersDark, () => true);
  const fontSizePx = useSyncExternalStore(
    fontSizeStore.subscribe,
    fontSizeStore.getSnapshot,
    fontSizeStore.getServerSnapshot
  );
  const [isSettingsOpen, setIsSettingsOpenState] = useState<boolean>(false);
  // The admin tab is hidden from readers; it opens directly only on the way
  // back from the Access sign-in.
  const [settingsInitialTab, setSettingsInitialTab] = useState<'preferences' | 'logs'>('preferences');
  const setIsSettingsOpen = useCallback((open: boolean) => {
    if (open) setSettingsInitialTab('preferences');
    setIsSettingsOpenState(open);
  }, []);
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState<boolean>(false);
  /** The drawer was opened by the tab bar's 搜尋 (search only), not 目錄. */
  const [isDrawerSearch, setIsDrawerSearch] = useState<boolean>(false);
  // Closing the drawer ends search mode, so 目錄 and other openers show the tree.
  if (!isMobileSidebarOpen && isDrawerSearch) setIsDrawerSearch(false);
  const [isZenMode, setIsZenMode] = useState<boolean>(false);
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(false);
  // Returning from Cloudflare Access sign-in (/admin/access redirects to
  // /#admin): reopen the settings panel where the sign-in started, then drop
  // the hash so a reload or a shared link does not reopen it.
  useEffect(() => {
    if (window.location.hash !== '#admin') return;
    const timer = setTimeout(() => {
      setSettingsInitialTab('logs');
      setIsSettingsOpenState(true);
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }, 0);
    return () => clearTimeout(timer);
  }, []);
  const favorites = useSyncExternalStore(
    subscribeFavorites,
    getFavoritesSnapshot,
    getFavoritesServerSnapshot
  );
  /**
   * A pending request to start a specific episode once its track list loads.
   *
   * `playTrack` lives in the audio context, which is *below* this component, so
   * the request is passed down to `CourseDetail` rather than played here.
   */
  const [autoPlayRequest, setAutoPlayRequest] = useState<AutoPlayRequest | null>(null);
  /** 1-based episode named by a shared /course/<id>/ep/<n> link, until shown. */
  const [focusEpisode, setFocusEpisode] = useState<number | null>(null);
  // The refreshed catalog does have the course: open it.
  const resolved = unresolved && courses.find((c) => c.id === unresolved.courseId);
  if (resolved) {
    setUnresolved(null);
    setSelectedCourse(resolved);
    if (unresolved.episode !== null) setFocusEpisode(unresolved.episode);
  }
  /** Bumped by the player's course link; the course list scrolls to the playing episode. */
  const [focusPlayingToken, setFocusPlayingToken] = useState<number>(0);

  // Compact layout by available width only (Apple HIG layout.md: adapt to
  // the space, not the device). It used to also sniff the user agent, so an
  // iPad at 1024 pt wide got the phone layout. The class mirrors the 960 px
  // media query for browsers that report the viewport late.
  useEffect(() => {
    const checkMobile = () => {
      setIsMobileViewport(window.innerWidth <= 960);
    };

    checkMobile();
    window.addEventListener('resize', checkMobile);
    return () => window.removeEventListener('resize', checkMobile);
  }, []);

  // Edge swipe opens the drawer, a leftward swipe closes it. The drawer
  // follows the finger while it moves (gestures.md › "Handle gestures as
  // responsively as possible"), and a swipe that starts on something that
  // scrolls sideways (related-course cards, the tag row, a zoomed handout) is
  // left to that element instead of also opening the drawer.
  useEffect(() => {
    if (!isMobileViewport) return;
    let startX = 0;
    let startY = 0;
    let isEdgeSwipe = false;
    let tracking = false;
    let dx = 0;

    const drawer = () => document.querySelector<HTMLElement>('.sidebar-wrapper');
    const resetDrawerStyle = () => {
      const el = drawer();
      if (!el) return;
      el.style.transform = '';
      el.style.transition = '';
    };

    const handleTouchStart = (e: TouchEvent) => {
      tracking = false;
      dx = 0;
      if (e.touches.length !== 1) return;
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      const target = e.target as Element | null;
      const onSideScroller = Boolean(target?.closest?.(SIDE_SCROLLERS));
      // Start near the left edge, but not on it: the outermost ~20px belong
      // to iOS Safari's back gesture, and claiming them opened the drawer
      // while the browser was also navigating back.
      isEdgeSwipe =
        !isMobileSidebarOpen && !onSideScroller && startX >= EDGE_SWIPE_MIN_X && startX <= EDGE_SWIPE_MAX_X;
    };

    const handleTouchMove = (e: TouchEvent) => {
      if (e.touches.length !== 1 || (!isEdgeSwipe && !isMobileSidebarOpen)) return;
      dx = e.touches[0].clientX - startX;
      const dy = e.touches[0].clientY - startY;
      if (!tracking) {
        // Decide once, on the first clear movement: sideways and the right way.
        if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
        if (Math.abs(dy) > Math.abs(dx) || (isEdgeSwipe ? dx <= 0 : dx >= 0)) {
          isEdgeSwipe = false;
          return;
        }
        tracking = true;
      }
      const el = drawer();
      if (!el) return;
      const width = el.offsetWidth || 320;
      el.style.transition = 'none';
      el.style.transform = isMobileSidebarOpen
        ? `translateX(${Math.max(-width, Math.min(0, dx))}px)`
        : `translateX(${Math.min(0, -width + dx)}px)`;
    };

    const handleTouchEnd = () => {
      if (!tracking) return;
      tracking = false;
      resetDrawerStyle();
      if (!isMobileSidebarOpen && isEdgeSwipe && dx > 50) setIsMobileSidebarOpen(true);
      else if (isMobileSidebarOpen && dx < -50) setIsMobileSidebarOpen(false);
      isEdgeSwipe = false;
    };

    window.addEventListener('touchstart', handleTouchStart, { passive: true });
    window.addEventListener('touchmove', handleTouchMove, { passive: true });
    window.addEventListener('touchend', handleTouchEnd, { passive: true });
    window.addEventListener('touchcancel', handleTouchEnd, { passive: true });

    return () => {
      window.removeEventListener('touchstart', handleTouchStart);
      window.removeEventListener('touchmove', handleTouchMove);
      window.removeEventListener('touchend', handleTouchEnd);
      window.removeEventListener('touchcancel', handleTouchEnd);
      resetDrawerStyle();
    };
  }, [isMobileSidebarOpen, isMobileViewport]);

  // Back closes the phone drawer and the settings dialog before it leaves
  // the page (Android back button, iOS back swipe).
  const closeDrawer = useCallback(() => setIsMobileSidebarOpen(false), []);
  const closeSettings = useCallback(() => setIsSettingsOpenState(false), []);
  useOverlayHistory('drawer', isMobileViewport && isMobileSidebarOpen, closeDrawer);
  useScrollLock('drawer', isMobileViewport && isMobileSidebarOpen);
  useScrollLock('settings', isMobileViewport && isSettingsOpen);
  useOverlayHistory('settings', isSettingsOpen, closeSettings);

  // Press Escape to exit Zen focus mode
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isZenMode) {
        setIsZenMode(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isZenMode]);


  // Resolved during render rather than in an effect: the applied theme is a
  // pure function of the preference and the OS setting, so deriving it keeps
  // the class in the same commit as the state that changed it (an effect would
  // paint one frame with the previous palette).
  const theme: ThemeType = resolveTheme(themePreference, prefersDark, lightPick, darkPick);

  // Restore saved theme, font size & last selected/played course from localStorage on mount
  useEffect(() => {
    try {
      // Theme, font size and favorites are read through their stores, so they
      // need no restore step here; only the selection remains.

      // Only the URL opens a course. `/` always shows the home page, where
      // 繼續上次的研讀 sits at the top (owner's choice, 2026-11-30): restoring
      // the last course left the address bar at `/` while a course was shown,
      // and returning readers never saw the home page.
      const fromUrl = currentCatalogLocation();
      const targetId = fromUrl.courseId;
      const dirFromUrl = dirFromPathname(window.location.pathname);
      if (dirFromUrl) {
        // Same external-system case as the course below: a /dir/… link.
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setSelectedDir({ key: dirFromUrl, filter: 'all' });
      }

      if (isCoursePath(window.location.pathname)) {
        const restoredCourse = initialCourses.find((c) => c.id === targetId);
        if (!restoredCourse) setUnresolved(fromUrl);
        if (restoredCourse) {
          // A shared episode link (/course/97/ep/12) shows that episode in the
          // list; it does not start playing by itself (and iOS would refuse
          // to without a tap anyway). See the last line of this block.
          //
          // Deliberately a state write in an effect. The stored selection is an
          // external system (the URL and localStorage) and cannot be read during
          // render without desynchronising SSR from the first client paint, so
          // this is React's documented "subscribe to an external system" case
          // rather than a render-phase cascade. `initialCourses` is memoised, so
          // this runs exactly once.
          setSelectedCourse(restoredCourse);
          if (fromUrl.episode !== null) setFocusEpisode(fromUrl.episode);
        }
      }
    } catch (e) {
      console.warn('Failed to restore settings from localStorage:', e);
    }
  }, [initialCourses]);

  /**
   * Adds/removes a course from the favorites list.
   *
   * Written through the shared store so the sidebar chips, the course header
   * star and the persisted record can never disagree about what is favorited.
   */
  const handleToggleFavorite = useCallback((course: CourseItem) => {
    const next = toggleFavorite(getFavoritesSnapshot(), course.id, course.name);
    saveFavorites(next);
  }, []);

  const handleSelectTheme = (newTheme: ThemePreference) => {
    // Leaving a held palette keeps it as that appearance's pick, so switching
    // 一律淺色（青瓷）→ 跟隨系統 still shows 青瓷 by day.
    if (themePreference !== 'system') {
      (prefersDarkTheme(themePreference) ? darkPickStore : lightPickStore).set(themePreference);
    }
    themeStore.set(newTheme);
  };

  /**
   * A palette tile sets the palette for its appearance. Under 跟隨系統 that is
   * all it does; when the reader holds one appearance, the tile also becomes
   * the applied theme so the tap has a visible result.
   */
  const handleSelectPalette = (palette: ThemeType, dark: boolean) => {
    (dark ? darkPickStore : lightPickStore).set(palette);
    if (themePreference !== 'system') themeStore.set(palette);
  };

  const handleSelectFontSizePx = (newPx: number) => {
    fontSizeStore.set(newPx);
  };

  /**
   * Responds to Back/Forward.
   *
   * A history traversal changes the address bar without going through
   * `handleSelectCourse`, so the selection has to be re-derived from the URL or
   * the page and the address bar disagree after a Back press.
   */
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handlePopState = () => {
      const location = currentCatalogLocation();
      const dir = dirFromPathname(window.location.pathname);
      setSelectedDir((prev) =>
        dir ? (prev && buildDirPath(prev.key) === buildDirPath(dir) ? prev : { key: dir, filter: 'all' }) : null
      );
      setUnresolved(null);
      if (!isCoursePath(window.location.pathname)) {
        setSelectedCourse(null);
        return;
      }
      // The catalog may not have loaded yet on a cold Back into a deep link, so
      // the row is resolved from whatever list the page currently holds.
      const match = courses.find((c) => c.id === location.courseId);
      setSelectedCourse(match ?? null);
      if (!match) setUnresolved(location);
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [courses]);

  const fetchCourses = useCallback(async () => {
    try {
      // Only show the spinner when there is genuinely nothing to render yet.
      // The bundled catalog is available synchronously, so a first-paint load
      // flashed "正在載入..." over a page that was already complete (visible as
      // home -> spinner -> home). A refresh with data on screen stays silent;
      // the fetched rows simply replace the bundled ones.
      if (!hasCoursesRef.current) setIsLoading(true);
      setError(null);
      // Revalidate rather than bust. The route answers with an ETag and
      // `no-cache`, so `cache: 'no-cache'` sends If-None-Match and an unchanged
      // ~900 KB catalog comes back as an empty 304. The old `?t=${Date.now()}`
      // made every URL unique, so the 304 path could never be reached.
      const res = await fetch('/api/courses', {
        cache: 'no-cache'
      });
      if (!res.ok) {
        throw new Error(`HTTP error ${res.status}`);
      }
      const data: unknown = await res.json();
      // Validate at the boundary. The payload comes from the network and was
      // previously cast straight to CourseItem[]; a single row missing `name`
      // then crashed the tree builder (`course.name.toLowerCase()`) and the
      // home portal (`c.name.includes(...)`), blanking the whole UI instead of
      // skipping one bad row.
      const rawList: unknown[] = Array.isArray((data as { courses?: unknown })?.courses)
        ? ((data as { courses: unknown[] }).courses)
        : [];
      const isCourseRow = (c: unknown): c is CourseItem => {
        if (!c || typeof c !== 'object') return false;
        const row = c as Record<string, unknown>;
        return (
          typeof row.id === 'number' &&
          Number.isFinite(row.id) &&
          typeof row.name === 'string'
        );
      };
      const courseList = rawList.filter(isCourseRow);
      setCatalogNews((prev) => {
        const next = parseCatalogNews(data);
        return sameCatalogNews(prev, next) ? prev : next;
      });
      if (rawList.length > 0 && courseList.length === 0) {
        setError('伺服器回傳的課程資料格式不正確');
      } else if (courseList.length > 0) {
        setCourses(courseList);
        hasCoursesRef.current = true;
        setSelectedCourse((prevSelected) => {
          if (prevSelected) {
            // Reuse the previous object when the refreshed row is unchanged.
            // `courseList` always contains freshly parsed objects, so returning
            // the new one unconditionally gave CourseDetail a new `course`
            // identity on every refresh (and on every /api/scan completion),
            // re-triggering its three discovery routines — 7-13 upstream
            // directory probes — even though nothing about the course changed.
            const updated = courseList.find((c) => c.id === prevSelected.id);
            if (!updated) return prevSelected;
            return shallowEqualCourse(prevSelected, updated) ? prevSelected : updated;
          }
          return null;
        });
        setError(null);
      } else {
        setError('伺服器回傳的課程清單為空');
      }
    } catch (err: unknown) {
      // Fall back to the bundled catalog, but surface the failure so the user
      // is not silently shown stale data. The initial state already holds the
      // bundled DB, so the UI remains usable.
      console.warn('Failed to refresh courses from API, using bundled DB:', err);
      if (!hasCoursesRef.current) {
        setError(err instanceof Error ? err.message : '無法載入課程資料庫');
      }
    } finally {
      setIsLoading(false);
      setIsCatalogChecked(true);
    }
    // Intentionally empty deps. Reading `courses.length` from the closure here
    // made this callback's identity depend on the course list, which
    // `setCourses` above mutates — so the mount effect below re-triggered
    // itself, refetching (and re-rendering the 684-row tree) whenever the
    // server row count differed from the local one. Reproduced: it settled
    // after 1-2 fetches while the count was stable but looped (never settling)
    // while the count alternated. The ref breaks that cycle.
  }, []);

  // Initial catalog refresh. The bundled catalog is already rendered, so this
  // only reconciles it with the server.
  //
  // The lint rule cannot see through the call: `fetchCourses` does contain a
  // `setIsLoading(true)`, but it is behind `if (!hasCoursesRef.current)`, which
  // is false on mount because the bundled catalog is present. The only state
  // write that can happen here is the one after the network round-trip.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void fetchCourses();
  }, [fetchCourses]);

  /**
   * The single way a course gets opened, from the tree, the home page cards or
   * 繼續研讀: records the visit, remembers the course, and pushes its URL.
   *
   * The entry points used to do this separately, so 接續播放 on the home page
   * left the address bar at `/` (Back then skipped the course) and courses
   * opened from the home page never reached 最近研讀.
   */
  const openCourse = (course: CourseItem) => {
    setSelectedCourse(course);
    setUnresolved(null);
    setSelectedDir(null);
    setIsMobileSidebarOpen(false);
    pushRecentCourse(course.id);
    pushCatalogUrl(course.id);
    // A new course starts at its title: the pane kept the previous course's
    // scroll position, so the new one opened half way down its list. Focus
    // moves to the title too, so screen readers announce the new course.
    if (typeof window !== 'undefined') {
      requestAnimationFrame(() => {
        window.scrollTo({ top: 0 });
        document.querySelector('.main-content-wrapper')?.scrollTo({ top: 0 });
        document.getElementById('course-title')?.focus({ preventScroll: true });
      });
    }
  };

  const handleSelectCourse = (course: CourseItem) => {
    openCourse(course);
  };

  /**
   * Opens a directory page: every course in one branch of the tree. Pushed
   * onto history like a course, so Back from a course returns to the list.
   */
  const handleOpenDirectory = (key: DirKey, filter: DirMediaFilter) => {
    setSelectedCourse(null);
    setUnresolved(null);
    setSelectedDir({ key, filter });
    setIsMobileSidebarOpen(false);
    setIsZenMode(false);
    if (typeof window === 'undefined') return;
    const next = buildDirPath(key);
    if (window.location.pathname !== next) {
      if (isOverlayHistoryEntry()) {
        window.history.replaceState({ courseId: null }, '', next);
      } else {
        window.history.pushState({ courseId: null }, '', next);
      }
    }
    requestAnimationFrame(() => {
      window.scrollTo({ top: 0 });
      document.querySelector('.main-content-wrapper')?.scrollTo({ top: 0 });
      document.getElementById('course-title')?.focus({ preventScroll: true });
    });
  };

  /**
   * Writes the selection into the address bar.
   *
   * `pushState` rather than the router: navigating through the App Router would
   * re-render this page component, remount `AudioProvider`, and stop playback.
   * The History entry is what makes the URL shareable and the Back button work.
   */
  const pushCatalogUrl = useCallback((courseId: number | null, episode?: number | null) => {
    if (typeof window === 'undefined') return;
    const next = buildCoursePath(courseId, episode);
    if (window.location.pathname + window.location.search === next) return;
    // Opening a course from the drawer: the drawer's own history entry (see
    // useOverlayHistory) is replaced rather than stacked on, so Back then
    // returns to the previous page and not to a closed drawer.
    if (isOverlayHistoryEntry()) {
      window.history.replaceState({ courseId }, '', next);
    } else {
      window.history.pushState({ courseId }, '', next);
    }
  }, []);

  /**
   * Opens the course that owns a stored position and asks it to start there.
   *
   * Selecting the course and queueing the episode are separate steps because
   * the episode list does not exist until `CourseDetail` has discovered it.
   */
  const handleResumeFromHome = (course: CourseItem, filename: string, position: number, next?: boolean) => {
    trackEvent('resume_home');
    // A course with no audio (video only) has nothing to queue; a request left
    // pending would play in whichever course opens next.
    setAutoPlayRequest(course.audio_path ? { filename, position, next } : null);
    openCourse(course);
  };

  /** Every series in the catalog (本地分 卷01…卷50, the 摩訶般若 chapters, …). */
  const seriesIndex = useMemo(() => buildSeriesIndex(courses), [courses]);

  /** Opens a course and starts its first episode once the list is known. */
  const handleStartCourse = (course: CourseItem) => {
    setAutoPlayRequest(course.audio_path ? { filename: '', position: 0, first: true } : null);
    openCourse(course);
  };

  /**
   * A course's last episode ended. When it is one part of a series and the
   * reader is on that course (or the home page), the next part starts, the way
   * an audiobook moves on to its next chapter. Elsewhere nothing happens: the
   * reader is busy with another course, and its page offers 「下一部」 later.
   */
  const selectedCourseIdRef = useRef<number | null>(null);
  useEffect(() => {
    selectedCourseIdRef.current = selectedCourse?.id ?? null;
  }, [selectedCourse]);
  const startCourseRef = useRef(handleStartCourse);
  useEffect(() => {
    startCourseRef.current = handleStartCourse;
  });
  const handleCourseEnded = useCallback(
    (courseId: number) => {
      const next = nextInSeries(seriesIndex, courseId);
      if (!next) return;
      const viewing = selectedCourseIdRef.current;
      if (viewing !== null && viewing !== courseId) return;
      trackEvent('series_next');
      startCourseRef.current(next);
    },
    [seriesIndex]
  );

  /** The player's course link: open that course and show the playing episode. */
  const handleOpenPlayingCourse = (courseId: number) => {
    const course = courses.find((c) => c.id === courseId);
    if (!course) return;
    if (selectedCourse?.id !== course.id) openCourse(course);
    setFocusPlayingToken((n) => n + 1);
  };

  /**
   * Names the open course in the browser tab, history and bookmarks.
   *
   * The page is one client-side app (and `/` is prerendered on Workers), so the
   * server-rendered title stayed 「玅境法軒 - …」 on every course. The original
   * title is kept and restored on the home page.
   *
   * Next re-renders its metadata <title> after hydration (seen on a deep link
   * to /course/<id>), which overwrote a title set once from an effect, so the
   * desired title is re-applied whenever the head's <title> changes.
   */
  const baseTitleRef = useRef<string | null>(null);
  const desiredTitleRef = useRef<string | null>(null);
  const dirTitle = useMemo(
    () => (selectedDir ? buildDirectoryListing(courses, selectedDir.key)?.title ?? null : null),
    [courses, selectedDir]
  );
  /** Phones: the top bar shows the open course's or directory's name once its heading scrolls away. */
  const pageHeading = selectedCourse?.name ?? dirTitle ?? null;
  const isMissingCourse = unresolved !== null && isCatalogChecked;
  const showHeadingInBar = useScrolledPastTitle(pageHeading);

  useEffect(() => {
    if (baseTitleRef.current === null) baseTitleRef.current = document.title;
    const desired = selectedCourse
      ? `${selectedCourse.name} | 玅境法軒`
      : dirTitle
        ? `${dirTitle} | 玅境法軒`
        : isMissingCourse
          ? '找不到這部課程 | 玅境法軒'
          : baseTitleRef.current;
    desiredTitleRef.current = desired;
    if (document.title !== desired) document.title = desired;
  }, [selectedCourse, dirTitle, isMissingCourse]);

  useEffect(() => {
    const observer = new MutationObserver(() => {
      const desired = desiredTitleRef.current;
      if (desired && document.title !== desired) document.title = desired;
    });
    observer.observe(document.head, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, []);

  /**
   * Matches the browser chrome (the phone's address bar) to the active theme.
   *
   * The viewport's static theme-color is the light cream, but the default theme
   * is dark, so phones showed a cream bar above a dark page.
   */
  useEffect(() => {
    const root = document.querySelector<HTMLElement>('.app-root');
    const color = root ? getComputedStyle(root).getPropertyValue('--bg-main').trim() : '';
    if (!color) return;
    let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement('meta');
      meta.name = 'theme-color';
      document.head.appendChild(meta);
    }
    meta.content = color;
  }, [theme]);

  // The drawer closes on Escape, like the settings dialog. Opening it moves
  // focus inside (keyboard and screen-reader users otherwise stay on the menu
  // button behind the backdrop); closing it returns focus to the menu button
  // if focus was still in the drawer.
  useEffect(() => {
    if (!isMobileSidebarOpen) return;
    const drawer = document.getElementById('course-drawer');
    // Not when 搜尋 already put focus on the drawer's search box.
    const focusTimer = setTimeout(() => {
      if (!drawer?.contains(document.activeElement)) drawer?.focus({ preventScroll: true });
    }, 0);
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsMobileSidebarOpen(false);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      clearTimeout(focusTimer);
      window.removeEventListener('keydown', handleKeyDown);
      const active = document.activeElement;
      if (!active || active === document.body || drawer?.contains(active)) {
        document.querySelector<HTMLElement>('.mobile-menu-btn')?.focus({ preventScroll: true });
      }
    };
  }, [isMobileSidebarOpen]);

  /**
   * 搜尋: open the drawer with its search box focused. The focus call has to
   * run inside the tap itself or iOS will not raise the keyboard, so the
   * drawer's `inert` is lifted here rather than waiting for the re-render.
   */
  const handleOpenSearch = useCallback(() => {
    setIsSettingsOpen(false);
    setIsDrawerSearch(true);
    setIsMobileSidebarOpen(true);
    const drawer = document.getElementById('course-drawer');
    if (drawer) drawer.inert = false;
    const input = drawer?.querySelector<HTMLInputElement>('.search-input');
    input?.focus({ preventScroll: true });
  }, [setIsSettingsOpen]);

  const handleGoHome = useCallback(() => {
    setSelectedCourse(null);
    setUnresolved(null);
    setSelectedDir(null);
    setIsMobileSidebarOpen(false);
    setIsZenMode(false);
    if (typeof window !== 'undefined' && window.location.pathname !== '/') {
      // Same rule as pushCatalogUrl: replace a drawer's history entry.
      if (isOverlayHistoryEntry()) {
        window.history.replaceState({ courseId: null }, '', '/');
      } else {
        window.history.pushState({ courseId: null }, '', '/');
      }
    }
    if (typeof window !== 'undefined') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
      const mainEl = document.querySelector('.main-content-wrapper');
      if (mainEl) {
        mainEl.scrollTo({ top: 0, behavior: 'smooth' });
      }
    }
  }, []);

  return (
    <AudioProvider>
      <div
        className={`app-root ${theme} ${isZenMode ? 'zen-mode-root' : ''} ${isMobileViewport ? 'is-mobile-screen' : ''}`}
        style={
          {
            // The site's 文字大小 setting as a multiplier on the type scale
            // (base.css), so it stacks on the reader's system text size.
            '--font-scale': String(fontSizePx / DEFAULT_FONT_SIZE_PX)
          } as React.CSSProperties
        }
      >
        {/* Keyboard users otherwise tab through the 684-row course tree before
            reaching the content; this jumps straight to the main pane. */}
        <a href="#main-content" className="skip-to-content">
          跳至主要內容
        </a>

        {/* Mobile Top Navbar */}
        <div className="mobile-navbar">
          <button
            className="mobile-menu-btn"
            onClick={() => setIsMobileSidebarOpen(!isMobileSidebarOpen)}
            aria-expanded={isMobileSidebarOpen}
            aria-controls="course-drawer"
          >
            <Icon name="menu" /> 目錄
          </button>
          {showHeadingInBar && pageHeading ? (
            <button
              type="button"
              className="mobile-title mobile-title-page"
              onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
              title="回到頁首"
            >
              {pageHeading}
            </button>
          ) : (
            <span
              className="mobile-title clickable"
              onClick={handleGoHome}
              role="button"
              tabIndex={0}
              title="點擊回到玅境法軒首頁"
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  handleGoHome();
                }
              }}
            >
              玅境法軒
            </span>
          )}
          {isOfflineReady && (
            <span className="offline-ready-badge" title="已啟用離線快取：聽過的講記可在無網路時重聽">
              離線
            </span>
          )}
          <button
            className="settings-open-btn mobile-settings-btn"
            onClick={() => setIsSettingsOpen(true)}
            title="開啟系統與字體設定面板"
          >
            <Icon name="settings" /> 設定
          </button>
        </div>

        <MainLayout
          isMobileSidebarOpen={isMobileSidebarOpen}
          isDrawerSearch={isDrawerSearch}
          setIsMobileSidebarOpen={setIsMobileSidebarOpen}
          courses={courses}
          selectedCourse={selectedCourse}
          handleSelectCourse={handleSelectCourse}
          theme={theme}
          setIsSettingsOpen={setIsSettingsOpen}
          isLoading={isLoading}
          error={error}
          onRetryLoad={() => void fetchCourses()}
          isZenMode={isZenMode}
          setIsZenMode={setIsZenMode}
          isMobileViewport={isMobileViewport}
          onGoHome={handleGoHome}
          favorites={favorites}
          onToggleFavorite={handleToggleFavorite}
          onResume={handleResumeFromHome}
          autoPlayRequest={autoPlayRequest}
          onAutoPlayConsumed={() => setAutoPlayRequest(null)}
          focusPlayingToken={focusPlayingToken}
          focusEpisode={focusEpisode}
          onFocusEpisodeConsumed={() => setFocusEpisode(null)}
          seriesIndex={seriesIndex}
          onStartCourse={handleStartCourse}
          onCourseEnded={handleCourseEnded}
          catalogNews={catalogNews}
          selectedDir={selectedDir}
          onOpenDirectory={handleOpenDirectory}
          missingCourse={unresolved ? (isCatalogChecked ? 'missing' : 'checking') : null}
        />

        {/* Settings Modal Panel */}
        <SettingsModal
          isOpen={isSettingsOpen}
          onClose={() => setIsSettingsOpen(false)}
          theme={themePreference}
          lightPick={themePreference !== 'system' && !prefersDarkTheme(themePreference) ? themePreference : lightPick}
          darkPick={themePreference !== 'system' && prefersDarkTheme(themePreference) ? themePreference : darkPick}
          onSelectTheme={handleSelectTheme}
          onSelectPalette={handleSelectPalette}
          fontSizePx={fontSizePx}
          onSelectFontSize={handleSelectFontSizePx}
          onRefreshCourses={fetchCourses}
          initialTab={settingsInitialTab}
          courses={courses}
        />

        {/* Global Floating Audio Player */}
        <GlobalAudioPlayer onOpenPlayingCourse={handleOpenPlayingCourse} />

        {/* Phones: 首頁 / 目錄 / 搜尋 / 設定 within thumb reach. */}
        {!isZenMode && (
          <MobileTabBar
            current={
              isSettingsOpen
                ? 'settings'
                : isMobileSidebarOpen
                  ? isDrawerSearch
                    ? 'search'
                    : 'drawer'
                  : selectedDir && !selectedCourse
                    ? 'drawer'
                    : !selectedCourse && !selectedDir
                      ? 'home'
                      : null
            }
            isDrawerOpen={isMobileSidebarOpen}
            onHome={handleGoHome}
            onDrawer={() => {
              setIsDrawerSearch(false);
              setIsMobileSidebarOpen(!isMobileSidebarOpen || isDrawerSearch);
            }}
            onSearch={handleOpenSearch}
            onSettings={() => setIsSettingsOpen(true)}
          />
        )}
      </div>
    </AudioProvider>
  );
}
