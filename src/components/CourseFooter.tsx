'use client';

import React, { useMemo } from 'react';
import type { CourseItem } from '@/types/course';
import type { CourseProgressSummary } from '@/lib/courseProgress';
import { formatClock } from '@/lib/courseProgress';
import Icon from './Icon';
import { buildCoursePath } from '@/lib/catalogUrl';
import { buildDirPath, type DirKey, type DirMediaFilter } from '@/lib/catalogDirectory';
import {
  courseByline,
  mediaLabels,
  relatedCourses,
  topicCourseCount,
  topicDirOf,
  topicLabelOf
} from '@/lib/courseFooter';
import type { CatalogNews } from '@/lib/recentUpdates';
import SiteColophon from './SiteColophon';
import { trackEvent } from '@/lib/usageStats';
import type { SeriesPlacement } from './CourseDetail';
import packageInfo from '../../package.json';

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
 * The course page footer (v3.1.0, trimmed): the one next step, related
 * lectures and the site colophon. 我的學習 lives on the home page, 最近更新 on
 * the home page, the categories in the sidebar and the 目錄 tab, so the footer
 * no longer repeats them.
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
  noteCount,
  onContinue,
  onReview,
  onOpenNotes,
  onOpenCourse,
  onStartCourse,
  onOpenDirectory
}: CourseFooterProps) {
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

  let eyebrow = '接下來';
  /** Card title: this course, or for the series/extension states what comes next. */
  let title = course.name;
  /** The step row: headline + one line of detail (null when there is no step). */
  let stepHead: string | null = null;
  let stepSub: string | null = null;
  let stepAction: (() => void) | null = null;
  /** Shown under the title when there is no step row. */
  let blurb: string | null = null;

  if (summary && next) {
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

  const openCourse = (c: CourseItem) => () => onOpenCourse?.(c);
  const openDir = (key: DirKey) => () => onOpenDirectory?.(key, 'all');

  return (
    <footer className="course-footer" aria-label="課程頁尾：接下來可以做什麼">
      {/* 1. The one next step. Not while this course plays: the progress card
          and the player already hold pause and the episode (v3.1.0). */}
      {!nowPlaying && (
      <section className="cf-next" aria-labelledby="cf-next-title">
        <span className="cf-eyebrow">{eyebrow}</span>
        {/* The page title already names this course; the card only names
            another one (the next part of a series, a topic). */}
        <h2
          className={`cf-next-title ${title === course.name ? 'visually-hidden' : ''}`}
          id="cf-next-title"
          title={title}
        >
          {title}
        </h2>
        {blurb && <p className="cf-next-blurb">{blurb}</p>}

        {stepHead && stepAction && (
          <button type="button" className="cf-step" onClick={stepAction}>
            <span className="cf-step-play" aria-hidden="true">
              <Icon name="play" size={1.1} />
            </span>
            <span className="cf-step-text">
              <span className="cf-step-head">{stepHead}</span>
              {stepSub && <span className="cf-step-sub">{stepSub}</span>}
            </span>
          </button>
        )}

        <div className="cf-next-foot">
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
      </section>
      )}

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

      {/* 3. Colophon */}
      <SiteColophon topFocusId="course-title">
        <p className="sc-fine">
          講記著作權屬法雲資訊網（<a href="https://www.fayun.org" target="_blank" rel="noopener noreferrer">fayun.org</a>）及相關著作權人 · v{packageInfo.version}
        </p>
      </SiteColophon>
    </footer>
  );
}
