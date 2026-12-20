'use client';

import React, { useEffect, useMemo, useDeferredValue, useState, useSyncExternalStore } from 'react';
import Icon from './Icon';
import { CourseItem } from '@/types/course';
import {
  subscribeProgress,
  getResumeSnapshot,
  getResumeServerSnapshot
} from '@/lib/playbackStore';
import {
  pickDailyPicks,
  pickDailySaying,
  sayingText,
  DAILY_PICK_COUNT
} from '@/lib/dailyPicks';
import { useIsHydrated, useDayIndex } from '@/lib/useDailyPicks';
import { courseMatchesQuery, rankCourseMatches, suggestCourses } from '@/lib/courseSearch';
import { trackEvent } from '@/lib/usageStats';
import type { FavoriteRecord } from '@/lib/playbackStore';
import MyLearning from './MyLearning';
import { cleanEpisodeName } from '@/lib/episodeName';
import LearningPaths from './LearningPaths';
import RecentUpdates from './RecentUpdates';
import type { CatalogNews } from '@/lib/recentUpdates';
import SiteColophon from './SiteColophon';
import packageInfo from '../../package.json';

/** How many matches the home page search lists before pointing to the tree. */
const HOME_SEARCH_LIMIT = 8;

const EMPTY_NEWS: CatalogNews = { scannedAt: '', updates: [] };

interface HomePortalProps {
  courses: CourseItem[];
  onSelectCourse: (course: CourseItem) => void;
  onOpenMobileMenu?: () => void;
  /** Resume the most recently played episode at its stored position. */
  onResume?: (course: CourseItem, filename: string, position: number, next?: boolean) => void;
  /** The reader's favourites, listed under 我的學習. */
  favorites?: FavoriteRecord[];
  /** The next part of a course's series, if any. */
  nextCourseFor?: (courseId: number) => CourseItem | null;
  /** Opens a course and starts its first episode. */
  onStartCourse?: (course: CourseItem) => void;
  /** 「最近更新」 from the catalog header. */
  catalogNews?: CatalogNews;
}

function formatResumeClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

/** 「美國法雲寺・1996・8 講」: where, when and how long, in one line. */
function pickMeta(course: CourseItem): string {
  const year = course.time ? String(course.time).replace(/\s*年$/, '') : '';
  return [course.location, year, course.total_episodes > 0 ? `${course.total_episodes} 講` : '']
    .filter(Boolean)
    .join('・');
}

export default function HomePortal({
  courses,
  onSelectCourse,
  onResume,
  favorites = [],
  nextCourseFor,
  onStartCourse,
  catalogNews = EMPTY_NEWS
}: HomePortalProps) {
  // Total statistics. The bundled catalog is always present at first paint, so
  // these are real counts; the previous hardcoded fallbacks (684/478/413) would
  // have masked a genuinely empty database.
  /**
   * The "continue listening" card.
   *
   * Read in an effect rather than during render: `localStorage` is not
   * available on the server, and reading it during render would make the
   * server-rendered hero differ from the client's first paint.
   */
  const recentProgress = useSyncExternalStore(
    subscribeProgress,
    getResumeSnapshot,
    getResumeServerSnapshot
  );

  const resumeCourse = useMemo(() => {
    if (!recentProgress) return null;
    return courses.find((c) => c.id === recentProgress.courseId) ?? null;
  }, [recentProgress, courses]);

  /**
   * Home page search.
   *
   * The only search used to be in the sidebar, which on a phone sits behind
   * the 目錄選單 drawer. Same matching as the tree (`courseMatchesQuery`).
   */
  const [homeQuery, setHomeQuery] = useState<string>('');
  const deferredHomeQuery = useDeferredValue(homeQuery);
  const homeMatches = useMemo(() => {
    const q = deferredHomeQuery.trim();
    if (!q) return null;
    return rankCourseMatches(courses.filter((c) => courseMatchesQuery(c, q)), q);
  }, [courses, deferredHomeQuery]);
  /** Near matches offered when nothing matches (typos, a variant character, a partial title). */
  const homeSuggestions = useMemo(
    () => (homeMatches && homeMatches.length === 0 ? suggestCourses(courses, deferredHomeQuery.trim()) : []),
    [homeMatches, courses, deferredHomeQuery]
  );
  // Count a fruitless search once the reader has stopped typing, not per keystroke.
  const noResult = Boolean(homeMatches && homeMatches.length === 0);
  useEffect(() => {
    if (!noResult) return;
    const timer = setTimeout(() => trackEvent('search_no_result'), 2500);
    return () => clearTimeout(timer);
  }, [noResult, deferredHomeQuery]);
  /** Highlighted result for ↑ ↓ and Enter, -1 for none. */
  const [activeMatch, setActiveMatch] = useState<number>(-1);

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const list = homeMatches?.slice(0, HOME_SEARCH_LIMIT) ?? [];
    if (list.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveMatch((i) => (i + 1) % list.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveMatch((i) => (i <= 0 ? list.length - 1 : i - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      onSelectCourse(list[activeMatch >= 0 ? activeMatch : 0]);
    } else if (e.key === 'Escape') {
      setHomeQuery('');
      setActiveMatch(-1);
    }
  };

  const totalCourses = courses.length;
  const hasCatalog = totalCourses > 0;

  /**
   * Today's rotating picks.
   *
   * Withheld until after hydration: the day is derived from the clock, and a
   * page rendered at 23:59:59 can legitimately produce a different trio on the
   * server than in the browser. Rendering nothing until mounted is cheaper than
   * reconciling a mismatch, and the section is below the fold anyway.
   */
  const isHydrated = useIsHydrated();
  const dayIndex = useDayIndex();
  const dailyPicks = useMemo(() => {
    if (!isHydrated || !hasCatalog) return [];
    return pickDailyPicks(courses, dayIndex, DAILY_PICK_COUNT);
  }, [isHydrated, courses, dayIndex, hasCatalog]);

  const dailySaying = useMemo(
    () => (isHydrated && hasCatalog ? pickDailySaying(courses, dayIndex) : null),
    [isHydrated, hasCatalog, courses, dayIndex]
  );

  return (
    <div className="home-portal-pane">
      {!hasCatalog && (
        <section className="home-hero-card">
          <h1 className="home-hero-title">課程資料庫尚未載入</h1>
          <p className="home-hero-intro">
            目前無法取得課程目錄。請於「設定 → 媒體同步與掃描紀錄」執行同步，或稍後再試。
          </p>
        </section>
      )}

      {/* Continue Listening — first for returning readers: `/` always shows
          the home page now, so this card is how they get back to a lecture. */}
      {hasCatalog && resumeCourse && recentProgress && (
        <section className="home-resume-card">
          <div className="resume-card-icon"><Icon name="clock" /></div>
          <div className="resume-card-body">
            <span className="resume-card-eyebrow">繼續上次的研讀</span>
            <h2 className="resume-card-course" title={resumeCourse.name}>{resumeCourse.name}</h2>
            <p className="resume-card-episode">
              {cleanEpisodeName(recentProgress.filename, resumeCourse.name)}
              <span className="resume-card-time">
                {recentProgress.finished
                  ? ' · ✓ 已聽完，接著聽下一集'
                  : ` · 已聽到 ${formatResumeClock(recentProgress.position)}`}
                {!recentProgress.finished &&
                  recentProgress.duration > 0 &&
                  ` / ${formatResumeClock(recentProgress.duration)}`}
              </span>
            </p>
            {recentProgress.duration > 0 && (
              <div className="resume-card-progress" aria-hidden="true">
                <div
                  className="resume-card-progress-fill"
                  style={{
                    width: `${Math.min(100, Math.max(0, (recentProgress.position / recentProgress.duration) * 100))}%`
                  }}
                />
              </div>
            )}
          </div>
          <div className="resume-card-actions">
            <button
              className="home-action-btn primary"
              onClick={() => {
                if (onResume) {
                  onResume(
                    resumeCourse,
                    recentProgress.filename,
                    recentProgress.position,
                    recentProgress.finished
                  );
                } else {
                  onSelectCourse(resumeCourse);
                }
              }}
              title={recentProgress.finished ? '播放這門課的下一集' : '從上次聽到的位置接續播放'}
            >
              {recentProgress.finished ? '▶ 播放下一集' : '▶ 接續播放'}
            </button>
            <button
              className="home-action-btn secondary"
              onClick={() => onSelectCourse(resumeCourse)}
              title="打開這門課程的集數清單"
            >
              查看課程
            </button>
          </div>
        </section>
      )}

      {/* Title and search. The intro and the collection counts moved to
          設定 › 關於本站 (v3.1.0); the sidebar already searches on desktop,
          so the search box here is for phones (CSS hides it at ≥961px). */}
      {hasCatalog && (
      <section className="home-hero-card home-hero-slim">
        <h1 className="home-hero-title">玅境長老經典講記典藏庫</h1>
        <div className="home-search" role="search">
          <input
            type="search"
            className="home-search-input"
            placeholder="搜尋經論、地點、年份…"
            aria-label="搜尋課程"
            value={homeQuery}
            onChange={(e) => {
              setHomeQuery(e.target.value);
              setActiveMatch(-1);
            }}
            onKeyDown={handleSearchKeyDown}
            role="combobox"
            aria-expanded={Boolean(homeMatches && homeMatches.length > 0)}
            aria-controls="home-search-list"
            aria-autocomplete="list"
            aria-activedescendant={activeMatch >= 0 ? `home-match-${activeMatch}` : undefined}
          />
          {homeMatches && (
            <div className="home-search-results" aria-live="polite">
              {homeMatches.length === 0 ? (
                <div className="home-search-empty">
                  <p>找不到符合「{deferredHomeQuery.trim()}」的課程</p>
                  {homeSuggestions.length > 0 && (
                    <p className="home-search-suggest">
                      您是不是要找：
                      {homeSuggestions.map((c) => (
                        <button
                          key={c.id}
                          type="button"
                          className="division-chip"
                          onClick={() => onSelectCourse(c)}
                        >
                          {c.name}
                          {c.time ? ` · ${c.time}` : ''}
                        </button>
                      ))}
                    </p>
                  )}
                </div>
              ) : (
                <>
                  <ul className="home-search-list" id="home-search-list" role="listbox" aria-label="搜尋結果">
                    {homeMatches.slice(0, HOME_SEARCH_LIMIT).map((c, i) => (
                      <li key={c.id} id={`home-match-${i}`} role="option" aria-selected={i === activeMatch}>
                        <button
                          type="button"
                          tabIndex={-1}
                          className={`home-search-item ${i === activeMatch ? 'active' : ''}`}
                          onClick={() => onSelectCourse(c)}
                        >
                          <span className="home-search-name">{c.name}</span>
                          <span className="home-search-meta">
                            {[c.sub_menu_title, c.time, c.total_episodes ? `${c.total_episodes} 講` : '']
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                  {homeMatches.length > HOME_SEARCH_LIMIT && (
                    <p className="home-search-more">
                      共 {homeMatches.length} 筆，以上為最相關的 {HOME_SEARCH_LIMIT} 筆；可再加關鍵字縮小範圍，或在左側目錄搜尋看全部
                    </p>
                  )}
                </>
              )}
            </div>
          )}
        </div>

      </section>
      )}

      {/* 最近更新: what the daily scan of fayun.org found, with dates and summaries. */}
      {hasCatalog && (
        <RecentUpdates news={catalogNews} courses={courses} onSelectCourse={onSelectCourse} />
      )}

      {/* 今日法語: one short teaching a day from 法語珠璣. */}
      {dailySaying && (
        <section className="daily-saying-card" aria-label="今日法語">
          <span className="daily-saying-label">今日法語</span>
          <p className="daily-saying-text">「{sayingText(dailySaying.name)}」</p>
          <div className="daily-saying-actions">
            <button
              type="button"
              className="home-action-btn secondary"
              onClick={() => (onStartCourse ? onStartCourse(dailySaying) : onSelectCourse(dailySaying))}
            >
              ▶ 聽這則法語
            </button>
          </div>
        </section>
      )}

      {/* Every course in progress and the favourites. */}
      {hasCatalog && (
        <MyLearning
          courses={courses}
          favorites={favorites}
          excludeCourseId={resumeCourse?.id ?? null}
          onSelectCourse={onSelectCourse}
          onResume={onResume}
          nextCourseFor={nextCourseFor}
          onStartCourse={onStartCourse}
        />
      )}

      {/* Suggested study paths (從這裡開始), or progress along the chosen one. */}
      {hasCatalog && (
        <LearningPaths courses={courses} onSelectCourse={onSelectCourse} onStartCourse={onStartCourse} />
      )}

      {/* Today's three picks: title and one line each, the whole row opens the course. */}
      {hasCatalog && dailyPicks.length > 0 && (
        <section className="home-daily-section" aria-labelledby="home-daily-title">
          <div className="section-header">
            <h2 className="section-title" id="home-daily-title">今日推薦</h2>
          </div>
          <div className="home-pick-list">
            {dailyPicks.map((course) => (
              <button
                key={course.id}
                type="button"
                className="home-pick"
                onClick={() => onSelectCourse(course)}
              >
                <span className="home-pick-icon" aria-hidden="true">
                  <Icon name={course.video_path ? 'video' : 'audio'} />
                </span>
                <span className="home-pick-body">
                  <span className="home-pick-title">{course.name}</span>
                  <span className="home-pick-meta">{pickMeta(course)}</span>
                </span>
                <span className="home-pick-chevron" aria-hidden="true">›</span>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* Site footer: kept on every page so readers have somewhere to go next. */}
      <footer className="home-site-footer">
        <SiteColophon>
          <p className="sc-fine">
            講記著作權屬法雲資訊網（<a href="https://www.fayun.org" target="_blank" rel="noopener noreferrer" className="copyright-link">fayun.org</a>）及相關著作權人 · v{packageInfo.version}
          </p>
        </SiteColophon>
      </footer>
    </div>
  );
}
