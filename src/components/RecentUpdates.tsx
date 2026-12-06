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

  return (
    <section className="home-updates-section" aria-labelledby="home-updates-title">
      <div className="section-header section-header-row">
        <div>
          <h2 className="section-title" id="home-updates-title">
            🆕 最近更新
          </h2>
          <span className="section-subtitle">每天 04:00（台北時間）比對法雲資訊網，新上架的影音會列在這裡</span>
        </div>
        {news.scannedAt && <span className="home-updates-scanned">最近比對：{scanLabel(news.scannedAt)}</span>}
      </div>

      {rows.length === 0 ? (
        <p className="home-updates-empty">目前沒有新上架的影音。下次比對發現新內容時，會附上日期與內容摘要列在這裡。</p>
      ) : (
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
      )}

      {rows.length > INITIAL_SHOWN && (
        <button type="button" className="home-action-btn secondary home-updates-more" onClick={() => setExpanded((v) => !v)}>
          {expanded ? '收合' : `顯示全部 ${rows.length} 項`}
        </button>
      )}
    </section>
  );
}
