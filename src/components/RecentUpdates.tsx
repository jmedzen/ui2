'use client';

import React, { useMemo, useState } from 'react';
import type { CourseItem } from '@/types/course';
import {
  KIND_LABEL,
  liveCourseFor,
  scanLabel,
  summarizeUpdate,
  updateDate,
  type CatalogNews
} from '@/lib/recentUpdates';

/** Entries shown before 顯示更多. */
const INITIAL_SHOWN = 5;

interface RecentUpdatesProps {
  news: CatalogNews;
  courses: CourseItem[];
  onSelectCourse: (course: CourseItem) => void;
}

/**
 * 「最近更新」: new audio/video the daily scan found on fayun.org, newest
 * first, each with the date it was found and a short summary. The data rides
 * in the catalog header, so this costs no request of its own.
 */
export default function RecentUpdates({ news, courses, onSelectCourse }: RecentUpdatesProps) {
  const [expanded, setExpanded] = useState(false);

  const rows = useMemo(
    () =>
      news.updates.map((u) => {
        const course = liveCourseFor(u, courses);
        return { update: u, course, summary: summarizeUpdate(u, course) };
      }),
    [news.updates, courses]
  );
  const shown = expanded ? rows : rows.slice(0, INITIAL_SHOWN);

  // v3.0.7: with nothing new, one quiet line instead of a whole empty box
  // high on the home page.
  if (rows.length === 0) {
    return (
      <p className="home-updates-quiet" role="note">
        <span className="home-updates-quiet-title">最近更新</span>
        目前沒有新上架的影音
        {news.scannedAt && <span className="home-updates-scanned">（最近刷新：{scanLabel(news.scannedAt)}）</span>}
      </p>
    );
  }

  return (
    <section className="home-updates-section" aria-labelledby="home-updates-title">
      <div className="section-header section-header-row">
        <h2 className="section-title" id="home-updates-title">
          最近更新
        </h2>
        {news.scannedAt && <span className="home-updates-scanned">最近刷新：{scanLabel(news.scannedAt)}</span>}
      </div>

      <ol className="home-updates-list">
        {shown.map(({ update, course, summary }) => (
          <li key={`${update.course_id}-${update.kind}-${update.at}`} className="home-update-item">
            <time className="home-update-date" dateTime={updateDate(update.at)}>
              {updateDate(update.at)}
            </time>
            <div className="home-update-body">
              <div className="home-update-head">
                <span className={`home-update-kind kind-${update.kind}`}>{KIND_LABEL[update.kind]}</span>
                {course ? (
                  <button type="button" className="home-update-name" onClick={() => onSelectCourse(course)}>
                    {update.name}
                  </button>
                ) : (
                  <span className="home-update-name">{update.name}</span>
                )}
              </div>
              <p className="home-update-meta">{[update.category, update.topic].filter(Boolean).join(' · ')}</p>
              {summary && <p className="home-update-summary">{summary}</p>}
            </div>
          </li>
        ))}
      </ol>

      {rows.length > INITIAL_SHOWN && (
        <button type="button" className="home-action-btn secondary home-updates-more" onClick={() => setExpanded((v) => !v)}>
          {expanded ? '收合' : `顯示全部 ${rows.length} 項`}
        </button>
      )}
    </section>
  );
}
