'use client';

import React, { useEffect, useMemo, useCallback, useDeferredValue, useState, useSyncExternalStore } from 'react';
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
  describeCourse,
  iconForCourse,
  dayLabelFromIndex,
  DAILY_PICK_COUNT
} from '@/lib/dailyPicks';
import { useIsHydrated, useDayIndex } from '@/lib/useDailyPicks';
import { courseMatchesQuery, rankCourseMatches, suggestCourses } from '@/lib/courseSearch';
import { trackEvent } from '@/lib/usageStats';
import type { FavoriteRecord } from '@/lib/playbackStore';
import MyLearning from './MyLearning';
import LearningPaths from './LearningPaths';

/** How many matches the home page search lists before pointing to the tree. */
const HOME_SEARCH_LIMIT = 8;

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
}

function formatResumeClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

export default function HomePortal({
  courses,
  onSelectCourse,
  onOpenMobileMenu,
  onResume,
  favorites = [],
  nextCourseFor,
  onStartCourse
}: HomePortalProps) {
  // Find flagship courses.
  //
  // `courses.find(c => name.includes(term))` returned whatever came first in
  // catalog order, which is not the flagship: 瑜伽師地論 resolved to a 58-episode
  // excerpt (id 104) although 本地分 has 478 episodes and 503 PDFs, and
  // 修止觀法門 resolved to a 1-episode audio clip instead of 修習止觀坐禪法要 (47).
  // Pick the most substantial match instead: an exact title wins, otherwise the
  // match with the most episodes (PDFs break ties).
  const pickFlagship = useCallback(
    (term: string, extra?: (c: CourseItem) => boolean) => {
      const matches = courses.filter(
        (c) => (c.name || '').includes(term) && (!extra || extra(c))
      );
      if (matches.length === 0) return null;
      const exact = matches.find((c) => (c.name || '').trim() === term);
      if (exact) return exact;
      return [...matches].sort(
        (a, b) =>
          (b.total_episodes || 0) - (a.total_episodes || 0) ||
          (b.pdfs?.length || 0) - (a.pdfs?.length || 0)
      )[0];
    },
    [courses]
  );

  const yogaCourse = useMemo(
    () => pickFlagship('瑜伽師地論') || courses[0] || null,
    [pickFlagship, courses]
  );

  const diamondCourse = useMemo(
    () => pickFlagship('金剛般若波羅蜜經') || pickFlagship('金剛'),
    [pickFlagship]
  );

  const prajnaCourse = useMemo(
    () => pickFlagship('摩訶般若波羅蜜經'),
    [pickFlagship]
  );

  const ahanCourse = useMemo(
    () => pickFlagship('雜阿含經') || pickFlagship('阿含'),
    [pickFlagship]
  );

  const sastraCourse = useMemo(
    () => pickFlagship('大智度論'),
    [pickFlagship]
  );

  const samathaCourse = useMemo(
    () => pickFlagship('修習止觀坐禪法要') || pickFlagship('修止觀法門') || pickFlagship('坐禪'),
    [pickFlagship]
  );

  // Core featured courses list
  const featuredCourses = useMemo(() => {
    const list: { course: CourseItem; tag: string; desc: string; icon: string }[] = [];

    // 《瑜伽師地論》 is not repeated here: the hero button and the 論藏 card
    // already lead to it, and a third card for it pushed the others down.
    if (diamondCourse) {
      list.push({
        course: diamondCourse,
        tag: '般若經藏 · 真空妙有',
        desc: '開演一切法無我、無人、無眾生、無壽者之究竟離相空觀，悟入無生法忍。',
        icon: '💎'
      });
    }

    if (prajnaCourse) {
      list.push({
        course: prajnaCourse,
        tag: '根本大經 · 菩薩廣行',
        desc: '大乘般若根本大部經典，深入詮釋二道五菩提、六波羅蜜多與諸法實相。',
        icon: '🪷'
      });
    }

    if (ahanCourse) {
      list.push({
        course: ahanCourse,
        tag: '原始正法 · 根本解脫',
        desc: '佛陀原始法教根本，如實觀察五蘊、十二處、十八界之無常、苦、空、無我。',
        icon: '📜'
      });
    }

    if (sastraCourse) {
      list.push({
        course: sastraCourse,
        tag: '龍樹大論 · 空宗寶典',
        desc: '龍樹菩薩釋大般若經之無盡寶藏，抉擇性空幻有，引導學人圓滿大乘佛道。',
        icon: '🏛️'
      });
    }

    if (samathaCourse) {
      list.push({
        course: samathaCourse,
        tag: '止觀雙運 · 實修指南',
        desc: '詳盡指導奢摩他（止）與毘婆舍那（觀）修習次第，入定離障、開顯聖智。',
        icon: '🧘'
      });
    }

    return list;
  }, [diamondCourse, prajnaCourse, ahanCourse, sastraCourse, samathaCourse]);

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
  const totalAudioCourses = useMemo(() => courses.filter((c) => Boolean(c.audio_path)).length, [courses]);
  const totalVideoCourses = useMemo(() => courses.filter((c) => Boolean(c.video_path)).length, [courses]);
  const totalPdfCourses = useMemo(() => courses.filter((c) => c.pdfs && c.pdfs.length > 0).length, [courses]);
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
    // Exclude the flagship courses (the featured cards and the hero's
    // 《瑜伽師地論》) so the rotating trio never repeats one already on the page.
    const flagshipIds = featuredCourses.map((entry) => entry.course.id);
    if (yogaCourse) flagshipIds.push(yogaCourse.id);
    return pickDailyPicks(courses, dayIndex, DAILY_PICK_COUNT, { excludeIds: flagshipIds });
  }, [isHydrated, courses, dayIndex, hasCatalog, featuredCourses, yogaCourse]);

  const dailySaying = useMemo(
    () => (isHydrated && hasCatalog ? pickDailySaying(courses, dayIndex) : null),
    [isHydrated, hasCatalog, courses, dayIndex]
  );

  // Pure function of the day index, so the label rolls over at midnight with
  // the picks and never reads the clock during render.
  const dailyPicksLabel = useMemo(
    () => (isHydrated ? dayLabelFromIndex(dayIndex) : ''),
    [isHydrated, dayIndex]
  );

  return (
    <div className="home-portal-pane">
      {!hasCatalog && (
        <section className="home-hero-card">
          <div className="home-hero-badge">
            <span className="home-hero-flower">🌸</span>
            <span className="home-hero-tag">玅境法軒 · 典藏總覽</span>
          </div>
          <h1 className="home-hero-title">課程資料庫尚未載入</h1>
          <p className="home-hero-intro">
            目前無法取得課程目錄。請於「⚙️ 設定 → 📜 媒體同步與掃描紀錄」執行同步，或稍後再試。
          </p>
        </section>
      )}

      {/* Continue Listening — first for returning readers: `/` always shows
          the home page now, so this card is how they get back to a lecture. */}
      {hasCatalog && resumeCourse && recentProgress && (
        <section className="home-resume-card">
          <div className="resume-card-icon">⏱️</div>
          <div className="resume-card-body">
            <span className="resume-card-eyebrow">繼續上次的研讀</span>
            <h2 className="resume-card-course">{resumeCourse.name}</h2>
            <p className="resume-card-episode">
              {recentProgress.filename.replace(/\.[^.]+$/, '')}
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

      {/* 今日法語: one short teaching a day from 法語珠璣. */}
      {dailySaying && (
        <section className="daily-saying-card" aria-label="今日法語">
          <span className="daily-saying-label">🪷 今日法語</span>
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

      {/* Hero Welcome Banner */}
      {hasCatalog && (
      <section className="home-hero-card">
        <div className="home-hero-badge">
          <span className="home-hero-flower">🌸</span>
          <span className="home-hero-tag">玅境法軒 · 典藏總覽</span>
        </div>

        <h1 className="home-hero-title">玅境長老經典講記典藏庫</h1>

        <p className="home-hero-subtitle">
          弘揚佛陀大乘第一義諦正法 · 宣演般若空性與瑜伽止觀 · 永續清淨法音無償流通
        </p>

        <p className="home-hero-intro">
          本站彙整法雲資訊網（<a href="https://www.fayun.org" target="_blank" rel="noopener noreferrer" className="copyright-link">fayun.org</a>）珍藏之玅境長老歷年講經開示，收錄完整原始音訊、影音講記與高清講義手稿筆記，提供十方僧俗大眾沉浸修習、止觀雙運。
        </p>

        <div className="home-search" role="search">
          <input
            type="search"
            className="home-search-input"
            placeholder={`🔍 搜尋 ${totalCourses} 門課程：經論名稱、地點、年份…`}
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

        <div className="home-hero-actions">
          {yogaCourse && (
            <button
              className="home-action-btn primary"
              onClick={() => onSelectCourse(yogaCourse)}
              title="立即進入長老一生弘化之重心典藏《瑜伽師地論》"
            >
              🌟 開始研讀核心講記：《瑜伽師地論》
            </button>
          )}

          {onOpenMobileMenu && (
            <button
              className="home-action-btn secondary mobile-only"
              onClick={onOpenMobileMenu}
              title="展開目錄檢視所有經論課程"
            >
              ☰ 展開 {totalCourses} 門全站目錄
            </button>
          )}
        </div>
      </section>
      )}

      {/* Realtime Archive Stats Grid */}
      {hasCatalog && (
      <section className="home-stats-grid">
        <div className="home-stat-card">
          <span className="stat-icon">📚</span>
          <div className="stat-data">
            <span className="stat-number">{totalCourses}</span>
            <span className="stat-label">門完整講記課程</span>
          </div>
        </div>

        <div className="home-stat-card">
          <span className="stat-icon">🎙️</span>
          <div className="stat-data">
            {/* A real count: "100%" was a slogan, and 161 courses have no audio. */}
            <span className="stat-number">{totalAudioCourses}</span>
            <span className="stat-label">門長老原音錄音</span>
          </div>
        </div>

        <div className="home-stat-card">
          <span className="stat-icon">🎥</span>
          <div className="stat-data">
            <span className="stat-number">{totalVideoCourses}</span>
            <span className="stat-label">部隨身影音開示</span>
          </div>
        </div>

        <div className="home-stat-card">
          <span className="stat-icon">📄</span>
          <div className="stat-data">
            <span className="stat-number">{totalPdfCourses}</span>
            <span className="stat-label">部手稿筆記與講義</span>
          </div>
        </div>
      </section>
      )}

      {/* Main study categories */}
      {hasCatalog && (
      <section className="home-divisions-section">
        <div className="section-header">
          <h2 className="section-title">🗂️ 主要學習法種類</h2>
          <span className="section-subtitle">點選代表經典立即進入深入修學</span>
        </div>

        <div className="home-divisions-grid">
          <div className="division-card">
            <div className="division-header">
              <span className="division-icon">📖</span>
              <div>
                <h3 className="division-name">佛法經論（經藏）</h3>
                <span className="division-meta">佛陀親說根本大乘經</span>
              </div>
            </div>
            <p className="division-desc">
              收錄金剛經、摩訶般若波羅蜜經、阿含經、法華經、維摩詰經、藥師經等多部經典，抉擇無上菩提道。
            </p>
            <div className="division-links">
              {diamondCourse && (
                <button className="division-chip" onClick={() => onSelectCourse(diamondCourse)}>
                  《金剛經》
                </button>
              )}
              {prajnaCourse && (
                <button className="division-chip" onClick={() => onSelectCourse(prajnaCourse)}>
                  《摩訶般若波羅蜜經》
                </button>
              )}
              {ahanCourse && (
                <button className="division-chip" onClick={() => onSelectCourse(ahanCourse)}>
                  《雜阿含經》
                </button>
              )}
            </div>
          </div>

          <div className="division-card">
            <div className="division-header">
              <span className="division-icon">🏛️</span>
              <div>
                <h3 className="division-name">釋論發微（論藏）</h3>
                <span className="division-meta">菩薩造論顯明正理</span>
              </div>
            </div>
            <p className="division-desc">
              收錄瑜伽師地論、大智度論、攝大乘論、中論、百法明門論，以深細智慧建立正見、遣除凡情執著。
            </p>
            <div className="division-links">
              {yogaCourse && (
                <button className="division-chip" onClick={() => onSelectCourse(yogaCourse)}>
                  《瑜伽師地論》
                </button>
              )}
              {sastraCourse && (
                <button className="division-chip" onClick={() => onSelectCourse(sastraCourse)}>
                  《大智度論》
                </button>
              )}
            </div>
          </div>

          <div className="division-card">
            <div className="division-header">
              <span className="division-icon">🧘</span>
              <div>
                <h3 className="division-name">禪修止觀（實修）</h3>
                <span className="division-meta">定慧等持身心寂滅</span>
              </div>
            </div>
            <p className="division-desc">
              長老親述坐禪實修指引、奢摩他入定法門、毘婆舍那如實觀察，引導行者遠離掉舉惛沈、生起無漏正智。
            </p>
            <div className="division-links">
              {samathaCourse && (
                <button className="division-chip" onClick={() => onSelectCourse(samathaCourse)}>
                  《修止觀法門》
                </button>
              )}
            </div>
          </div>
        </div>
      </section>
      )}

      {/* Today's Rotating Picks — between the study categories and the core
          recommendations, matching the featured card layout. */}
      {hasCatalog && dailyPicks.length > 0 && (
        <section className="home-daily-section">
          <div className="section-header">
            <h2 className="section-title">🎲 今日隨機推薦</h2>
            <span className="section-subtitle">
              每日更新一次的三部講記 · 為您與今日的因緣挑選
            </span>
          </div>

          <div className="featured-grid">
            {dailyPicks.map((course) => (
              <div
                key={course.id}
                className="featured-course-card daily-pick-card"
                onClick={() => onSelectCourse(course)}
                role="button"
                tabIndex={0}
                title={`進入研讀《${course.name}》`}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectCourse(course);
                  }
                }}
              >
                <div className="featured-card-top">
                  <span className="featured-icon">{iconForCourse(course)}</span>
                  <span className="featured-tag">{course.topic_title || '典藏講記'}</span>
                </div>

                <h3 className="featured-title">{course.name}</h3>

                <p className="featured-desc">{describeCourse(course)}</p>

                <div className="featured-meta-row">
                  <span className="featured-meta-item">📍 {course.location || '法雲寺禪學院'}</span>
                  {course.time && (
                    <span className="featured-meta-item">
                      🗓️ {/年/.test(String(course.time)) ? course.time : `${course.time} 年`}
                    </span>
                  )}
                  {course.total_episodes > 0 && (
                    <span className="featured-meta-item">🎧 {course.total_episodes} 講</span>
                  )}
                </div>

                <div className="featured-footer">
                  <div className="featured-badges">
                    {course.total_episodes > 0 && <span className="media-badge audio">🎙️ 音訊</span>}
                    {course.video_path && <span className="media-badge video">🎥 影音</span>}
                    {course.pdfs && course.pdfs.length > 0 && <span className="media-badge pdf">📚 講義</span>}
                  </div>
                  <span className="featured-enter-btn">開始研讀 ➜</span>
                </div>
              </div>
            ))}
          </div>

          <p className="daily-picks-note">
            <span className="daily-picks-badge">每日 00:00 更新</span>
            {dailyPicksLabel && <span className="daily-picks-date">今日：{dailyPicksLabel}</span>}
            <span className="daily-picks-hint">所有課程皆可於左側目錄自由瀏覽</span>
          </p>
        </section>
      )}

      {/* Featured Scripture Cards */}
      {hasCatalog && (
      <section className="home-featured-section">
        <div className="section-header">
          <h2 className="section-title">🌟 核心經典講記推薦</h2>
          <span className="section-subtitle">點擊卡片即可開始收聽音訊、觀看講記或研讀講義</span>
        </div>

        <div className="featured-grid">
          {featuredCourses.map(({ course, tag, desc, icon }) => (
            <div
              key={course.id}
              className="featured-course-card"
              onClick={() => onSelectCourse(course)}
              role="button"
              tabIndex={0}
              title={`進入研讀《${course.name}》`}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onSelectCourse(course);
                }
              }}
            >
              <div className="featured-card-top">
                <span className="featured-icon">{icon}</span>
                <span className="featured-tag">{tag}</span>
              </div>

              <h3 className="featured-title">{course.name}</h3>

              <p className="featured-desc">{desc}</p>

              <div className="featured-meta-row">
                <span className="featured-meta-item">📍 {course.location || '法雲寺禪學院'}</span>
                {/* Append the unit only when the catalog value does not already
                    carry it: 10 rows store "1997年" or "摘自2000年《…》", which
                    previously rendered as "1997年 年". */}
                {course.time && (
                  <span className="featured-meta-item">
                    🗓️ {/年/.test(String(course.time)) ? course.time : `${course.time} 年`}
                  </span>
                )}
                {course.total_episodes > 0 && (
                  <span className="featured-meta-item">🎧 {course.total_episodes} 講</span>
                )}
              </div>

              <div className="featured-footer">
                <div className="featured-badges">
                  {course.total_episodes > 0 && <span className="media-badge audio">🎙️ 音訊</span>}
                  {course.video_path && <span className="media-badge video">🎥 影音</span>}
                  {course.pdfs && course.pdfs.length > 0 && <span className="media-badge pdf">📚 講義</span>}
                </div>
                <span className="featured-enter-btn">開始研讀 ➜</span>
              </div>
            </div>
          ))}
        </div>
      </section>
      )}

      {/* Zen Footer Copyright Disclaimer */}
      <footer className="home-footer-disclaimer">
        <div className="footer-zen-divider">🌸 ☸ 🌸</div>
        <p className="footer-line">
          本站所收錄之所有經論講述錄音、MP3 音訊、影音講記檔及 PDF 筆記講義，
          其智慧財產權與著作權<strong>全權屬於 法雲資訊網 (<a href="https://www.fayun.org" target="_blank" rel="noopener noreferrer" className="copyright-link">fayun.org</a>) 及相關著作權人所有</strong>。
        </p>
        <p className="footer-subline">
          純為非營利弘法與十方學修無償流通 · 願正法久住 · 普利人天
        </p>
      </footer>
    </div>
  );
}
