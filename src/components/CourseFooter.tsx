'use client';

import React, { useMemo, useSyncExternalStore } from 'react';
import type { CourseItem } from '@/types/course';
import type { CourseProgressSummary } from '@/lib/courseProgress';
import {
  formatClock,
  getCourseActivitiesServerSnapshot,
  getCourseActivitiesSnapshot,
  subscribeCourseActivities
} from '@/lib/courseProgress';
import Icon from './Icon';
import { buildCoursePath, HOME_PATH } from '@/lib/catalogUrl';
import { buildDirPath, type DirKey, type DirMediaFilter } from '@/lib/catalogDirectory';
import {
  courseByline,
  mainCategories,
  mediaLabels,
  relatedCourses,
  topicCourseCount,
  topicDirOf,
  topicLabelOf
} from '@/lib/courseFooter';
import { KIND_LABEL, liveCourseFor, updateDate, type CatalogNews } from '@/lib/recentUpdates';
import SiteColophon from './SiteColophon';
import { trackEvent } from '@/lib/usageStats';
import type { SeriesPlacement } from './CourseDetail';
import packageInfo from '../../package.json';

const MAX_LEARNING = 3;
const MAX_UPDATES = 3;

interface CourseFooterProps {
  course: CourseItem;
  courses: readonly CourseItem[];
  series: SeriesPlacement | null;
  /** Null while the episode list is still loading or has no audio. */
  summary: CourseProgressSummary | null;
  /** The episode of this course in the player, if any (0-based index). */
  nowPlaying?: { index: number; playing: boolean } | null;
  /** Pauses or resumes the player (used while this course is playing). */
  onTogglePlay?: () => void;
  noteCount: number;
  catalogNews: CatalogNews | null;
  /** Starts the course's next episode (same as the progress card's button). */
  onContinue: () => void;
  /** Plays episode 1 again (the course is finished). */
  onReview: () => void;
  onOpenNotes: () => void;
  onOpenCourse?: (course: CourseItem) => void;
  onStartCourse?: (course: CourseItem) => void;
  onOpenDirectory?: (dir: DirKey, filter: DirMediaFilter) => void;
  onGoHome?: () => void;
}

/** A real link (open in a new tab, copy) that navigates in place on a plain click. */
function inPlace(handler: (() => void) | undefined) {
  return (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (!handler) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    handler();
  };
}

/**
 * The course page footer: what to do next, related lectures, the reader's own
 * learning, recent catalog updates, the categories, and the site colophon.
 *
 * Built only from data already in the browser (the catalog and this device's
 * learning records), so it adds no request and no D1 read.
 */
export default function CourseFooter({
  course,
  courses,
  series,
  summary,
  nowPlaying = null,
  onTogglePlay,
  noteCount,
  catalogNews,
  onContinue,
  onReview,
  onOpenNotes,
  onOpenCourse,
  onStartCourse,
  onOpenDirectory,
  onGoHome
}: CourseFooterProps) {
  const activities = useSyncExternalStore(
    subscribeCourseActivities,
    getCourseActivitiesSnapshot,
    getCourseActivitiesServerSnapshot
  );

  const byId = useMemo(() => new Map(courses.map((c) => [c.id, c])), [courses]);

  const seriesIds = useMemo(() => {
    if (!series) return new Set<number>();
    // Only the parts next to this one are offered (上一部 / 下一部), so the
    // rest of a long series stays out of the related list too.
    const ids = new Set<number>();
    if (series.prev) ids.add(series.prev.id);
    if (series.next) ids.add(series.next.id);
    return ids;
  }, [series]);

  const related = useMemo(() => relatedCourses(courses, course, seriesIds), [courses, course, seriesIds]);
  const topicDir = useMemo(() => topicDirOf(course), [course]);
  const topicCount = useMemo(() => topicCourseCount(courses, course), [courses, course]);
  const categories = useMemo(() => mainCategories(courses), [courses]);

  const learning = useMemo(
    () =>
      activities
        .filter((a) => a.courseId !== course.id && byId.has(a.courseId))
        .slice(0, MAX_LEARNING)
        .map((a) => {
          const c = byId.get(a.courseId) as CourseItem;
          const total = a.knownTotal || c.total_episodes || 0;
          return {
            course: c,
            finished: a.finished,
            total,
            percent: total > 0 ? Math.min(100, Math.round((a.finished / total) * 100)) : 0
          };
        }),
    [activities, byId, course.id]
  );

  const updates = useMemo(() => {
    if (!catalogNews) return [];
    const out: { key: string; date: string; kind: string; name: string; target: CourseItem | null }[] = [];
    for (const u of catalogNews.updates) {
      if (out.length >= MAX_UPDATES) break;
      const target = liveCourseFor(u, courses as CourseItem[]);
      if (target?.id === course.id) continue;
      out.push({
        key: `${u.at}|${u.course_id}|${u.kind}`,
        date: updateDate(u.at).slice(5).replace('-', '/'),
        kind: KIND_LABEL[u.kind],
        name: u.name,
        target
      });
    }
    return out;
  }, [catalogNews, courses, course.id]);

  // ── The one next step ────────────────────────────────────────────────
  // Layout (2026-12-18 redesign, proposal B): the course is the card's title,
  // and the step itself is one tappable row under it (round play button, what
  // happens, one quiet line of detail). Course-level progress and the notes
  // link sit in a small footer line. The old card stacked eyebrow, a 2-line
  // course name, the headline and a detail line at near-equal sizes with 2–4
  // px between them, so nothing read as the main point.
  const next = summary?.next ?? null;
  const allDone = Boolean(summary?.allDone);
  const seriesNext = series?.next ?? null;

  let eyebrow = '繼續研讀';
  /** Card title: this course, or for the series/extension states what comes next. */
  let title = course.name;
  /** The step row: headline + one line of detail (null when there is no step). */
  let stepHead: string | null = null;
  let stepSub: string | null = null;
  let stepIcon: 'play' | 'pause' = 'play';
  let stepAction: (() => void) | null = null;
  /** Shown under the title when there is no step row. */
  let blurb: string | null = null;

  if (summary && nowPlaying) {
    stepHead = `${nowPlaying.playing ? '正在聽' : '暫停於'}第 ${nowPlaying.index + 1} 集`;
    stepSub = nowPlaying.playing ? '點一下暫停' : '點一下繼續播放';
    stepIcon = nowPlaying.playing ? 'pause' : 'play';
    stepAction = onTogglePlay ?? null;
  } else if (summary && next) {
    stepHead =
      next.reason === 'resume'
        ? `接續第 ${next.index + 1} 集`
        : next.reason === 'next'
          ? `繼續第 ${next.index + 1} 集`
          : '從第 1 集開始聽';
    stepSub =
      next.reason === 'resume'
        ? `上次聽到 ${formatClock(next.position)}`
        : summary.untouched
          ? `本課共 ${summary.total} 集`
          : `第 ${next.index + 1} / ${summary.total} 集`;
    stepAction = () => {
      trackEvent('resume_course');
      onContinue();
    };
  } else if (allDone && summary) {
    eyebrow = '本課圓滿';
    if (seriesNext) {
      stepHead = `下一部：${seriesNext.name}`;
      stepSub = `系列《${series?.title}》第 ${(series?.position ?? 0) + 2} / ${series?.total} 部`;
    } else {
      blurb = `全部 ${summary.total} 集已聽完，可以從第 1 集再複習一遍，或從下方挑選同類講記`;
    }
  } else if (seriesNext) {
    eyebrow = '系列下一部';
    title = seriesNext.name;
    stepHead = '開始下一部';
    stepSub = `系列《${series?.title}》第 ${(series?.position ?? 0) + 2} / ${series?.total} 部`;
  } else {
    eyebrow = '延伸研讀';
    title = `《${topicLabelOf(course)}》相關講記`;
    blurb = '從下方的同類講記繼續，或瀏覽整個分類';
  }

  if (!stepAction && stepHead && seriesNext && onStartCourse) {
    stepAction = () => {
      trackEvent('series_next');
      onStartCourse(seriesNext);
    };
  }
  if (stepHead && !stepAction) {
    // Nothing to start (e.g. no onStartCourse): say it as plain text.
    blurb = stepSub ? `${stepHead}（${stepSub}）` : stepHead;
    stepHead = null;
  }

  const showProgress = Boolean(summary && summary.total > 0 && (!summary.untouched || nowPlaying));
  const progressText = summary
    ? allDone
      ? `已聽完全部 ${summary.total} 集`
      : showProgress
        ? `已聽完 ${summary.finished} / ${summary.total} 集`
        : '一集一集慢慢聽'
    : null;

  const openCourse = (c: CourseItem) => () => onOpenCourse?.(c);
  const openDir = (key: DirKey) => () => onOpenDirectory?.(key, 'all');

  return (
    <footer className="course-footer" aria-label="課程頁尾：接下來可以做什麼">
      <div className="cf-ornament" aria-hidden="true">
        <span className="cf-ornament-line" />
        <span className="cf-seal">玅</span>
        <span className="cf-ornament-line" />
      </div>

      {/* 1. The one next step */}
      <section className="cf-next" aria-labelledby="cf-next-title">
        <span className="cf-eyebrow">{eyebrow}</span>
        <h2 className="cf-next-title" id="cf-next-title" title={title}>
          {title}
        </h2>
        {blurb && <p className="cf-next-blurb">{blurb}</p>}

        {stepHead && stepAction && (
          <button type="button" className="cf-step" onClick={stepAction}>
            <span className="cf-step-play" aria-hidden="true">
              <Icon name={stepIcon} size={1.1} />
            </span>
            <span className="cf-step-text">
              <span className="cf-step-head">{stepHead}</span>
              {stepSub && <span className="cf-step-sub">{stepSub}</span>}
            </span>
          </button>
        )}

        <div className="cf-next-foot">
          {progressText ? (
            <span className="cf-next-progress">
              {showProgress && summary && (
                <span className="cf-next-bar" aria-hidden="true">
                  <i style={{ width: `${summary.percent}%` }} />
                </span>
              )}
              {progressText}
            </span>
          ) : (
            <span />
          )}
          <span className="cf-next-links">
            {allDone && (
              <button type="button" className="cf-link" onClick={onReview}>
                ↺ 從頭複習
              </button>
            )}
            <button type="button" className="cf-link" onClick={onOpenNotes}>
              {noteCount > 0 ? `本課筆記 ${noteCount} 則` : '寫下心得'} ›
            </button>
          </span>
        </div>
        {series && (series.prev || series.next) && (
          <nav className="cf-series" aria-label={`系列《${series.title}》`}>
            {series.prev ? (
              <a
                className="cf-series-link prev"
                href={buildCoursePath(series.prev.id)}
                onClick={inPlace(openCourse(series.prev))}
              >
                <span className="cf-series-dir">‹ 上一部</span>
                <span className="cf-series-name">{series.prev.name}</span>
              </a>
            ) : (
              <span />
            )}
            {series.next && (
              <a
                className="cf-series-link next"
                href={buildCoursePath(series.next.id)}
                onClick={inPlace(openCourse(series.next))}
              >
                <span className="cf-series-dir">下一部 ›</span>
                <span className="cf-series-name">{series.next.name}</span>
              </a>
            )}
          </nav>
        )}
      </section>

      {/* 2. Related lectures */}
      {related.courses.length > 0 && (
        <section className="cf-related" aria-labelledby="cf-related-title">
          <header className="cf-head">
            <div>
              <span className="cf-eyebrow">同類講記</span>
              <h2 className="cf-title" id="cf-related-title">
                {related.scope === 'topic'
                  ? `同屬《${topicLabelOf(course)}》`
                  : related.sameTopic > 0
                    ? `《${topicLabelOf(course)}》與延伸講記`
                    : `更多${related.scope === 'sub' ? course.sub_menu_title : course.main_menu_title}`}
              </h2>
            </div>
            {topicCount > 1 && (
              <a
                className="cf-more"
                href={buildDirPath(topicDir)}
                onClick={inPlace(openDir(topicDir))}
              >
                瀏覽本主題全部 {topicCount} 部 <span aria-hidden="true">→</span>
              </a>
            )}
          </header>
          <ul className="cf-cards">
            {related.courses.map((c) => (
              <li key={c.id}>
                <a className="cf-card" href={buildCoursePath(c.id)} onClick={inPlace(openCourse(c))}>
                  <span className="cf-card-meta">
                    {topicDirOf(c).topic === topicDir.topic && c.sub_menu === course.sub_menu
                      ? courseByline(c) || c.sub_menu_title
                      : [topicLabelOf(c), courseByline(c)].filter(Boolean).join(' · ')}
                  </span>
                  <span className="cf-card-name">{c.name}</span>
                  <span className="cf-card-foot">
                    {c.total_episodes > 0 && <span className="cf-card-count">{c.total_episodes} 講</span>}
                    {mediaLabels(c).map((m) => (
                      <span key={m} className={`cf-chip cf-chip-${m}`}>
                        {m}
                      </span>
                    ))}
                  </span>
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* 3. Keep going: my learning · recent updates · categories */}
      <div className="cf-columns">
        <section className="cf-col" aria-labelledby="cf-learning-title">
          <span className="cf-eyebrow">我的學習</span>
          <h2 className="cf-col-title" id="cf-learning-title">
            正在研讀
          </h2>
          {learning.length > 0 ? (
            <ul className="cf-list">
              {learning.map((l) => (
                <li key={l.course.id}>
                  <a
                    className="cf-list-link"
                    href={buildCoursePath(l.course.id)}
                    onClick={inPlace(openCourse(l.course))}
                  >
                    <span className="cf-list-name">{l.course.name}</span>
                    <span className="cf-list-meta">
                      {l.total > 0 ? `${l.finished} / ${l.total} 集` : `已聽 ${l.finished} 集`}
                    </span>
                    {l.total > 0 && (
                      <span className="cf-mini-bar" aria-hidden="true">
                        <span style={{ width: `${l.percent}%` }} />
                      </span>
                    )}
                  </a>
                </li>
              ))}
            </ul>
          ) : (
            <p className="cf-empty">聽過的其他講記會出現在這裡，方便隨時接續。紀錄只存在這台裝置。</p>
          )}
          {onGoHome && (
            <a className="cf-more small" href={HOME_PATH} onClick={inPlace(onGoHome)}>
              學習總覽與學習路徑 <span aria-hidden="true">→</span>
            </a>
          )}
        </section>

        <section className="cf-col" aria-labelledby="cf-updates-title">
          <span className="cf-eyebrow">最近更新</span>
          <h2 className="cf-col-title" id="cf-updates-title">
            新上架與新增集數
          </h2>
          {updates.length > 0 ? (
            <ul className="cf-list">
              {updates.map((u) => (
                <li key={u.key}>
                  {u.target ? (
                    <a
                      className="cf-list-link"
                      href={buildCoursePath(u.target.id)}
                      onClick={inPlace(openCourse(u.target))}
                    >
                      <span className="cf-list-name">{u.name}</span>
                      <span className="cf-list-meta">
                        <time>{u.date}</time> · {u.kind}
                      </span>
                    </a>
                  ) : (
                    <span className="cf-list-link is-static">
                      <span className="cf-list-name">{u.name}</span>
                      <span className="cf-list-meta">
                        <time>{u.date}</time> · {u.kind}
                      </span>
                    </span>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="cf-empty">每日清晨自動與法雲資訊網比對，有新講記時會列在這裡。</p>
          )}
        </section>

        <section className="cf-col" aria-labelledby="cf-cats-title">
          <span className="cf-eyebrow">經論分類</span>
          <h2 className="cf-col-title" id="cf-cats-title">
            瀏覽典藏
          </h2>
          <ul className="cf-cats">
            {categories.map((cat) => (
              <li key={cat.key.main}>
                <a
                  className={`cf-cat ${cat.key.main === course.main_menu ? 'is-current' : ''}`}
                  href={buildDirPath(cat.key)}
                  onClick={inPlace(openDir(cat.key))}
                  aria-current={cat.key.main === course.main_menu ? 'true' : undefined}
                >
                  <span>{cat.title}</span>
                  <span className="cf-cat-count">{cat.count}</span>
                </a>
              </li>
            ))}
          </ul>
        </section>
      </div>

      {/* 4. Colophon */}
      <SiteColophon
        topFocusId="course-title"
        links={
          <>
            {onGoHome && (
              <a href={HOME_PATH} onClick={inPlace(onGoHome)}>
                首頁
              </a>
            )}
            <a href={buildDirPath(topicDir)} onClick={inPlace(openDir(topicDir))}>
              本課分類
            </a>
            <a href="https://www.fayun.org" target="_blank" rel="noopener noreferrer">
              法雲資訊網 ↗
            </a>
          </>
        }
      >
        <p className="sc-fine">
          典藏 {courses.length} 部講記 · 講記著作權屬法雲資訊網及相關著作權人 · v{packageInfo.version}
        </p>
      </SiteColophon>
    </footer>
  );
}
