'use client';

import React, { useMemo, useState } from 'react';
import Icon from './Icon';
import type { CourseItem } from '@/types/course';
import {
  buildDirectoryListing,
  buildDirPath,
  courseMatchesMedia,
  type DirKey,
  type DirMediaFilter
} from '@/lib/catalogDirectory';

interface DirectoryViewProps {
  courses: CourseItem[];
  dirKey: DirKey;
  /** The sidebar's media filter when the pill was pressed. */
  initialFilter: DirMediaFilter;
  onSelectCourse: (course: CourseItem) => void;
  onOpenDirectory: (dir: DirKey, filter: DirMediaFilter) => void;
  onGoHome: () => void;
}

const FILTERS: { id: DirMediaFilter; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'audio', label: '音訊' },
  { id: 'video', label: '影音' },
  { id: 'pdf', label: '講義' }
];

/**
 * One branch of the catalog tree as a page: every course in a 主分類,
 * 子分類 or 主題, grouped by the next level down. Built from the catalog
 * already in the browser, so it costs no request of its own.
 */
export default function DirectoryView({
  courses,
  dirKey,
  initialFilter,
  onSelectCourse,
  onOpenDirectory,
  onGoHome
}: DirectoryViewProps) {
  const [filter, setFilter] = useState<DirMediaFilter>(initialFilter);
  const listing = useMemo(() => buildDirectoryListing(courses, dirKey), [courses, dirKey]);

  if (!listing) {
    return (
      <div className="dir-page">
        <nav className="dir-breadcrumbs" aria-label="目錄路徑">
          <button type="button" className="dir-crumb" onClick={onGoHome}>
            首頁
          </button>
        </nav>
        <h1 className="dir-title">找不到這個目錄</h1>
        <p className="dir-summary">這個連結的目錄已不存在，或課程目錄已更新。請從左側目錄重新選擇。</p>
      </div>
    );
  }

  const filterCount: Record<DirMediaFilter, number> = {
    all: listing.courses.length,
    audio: listing.counts.audio,
    video: listing.counts.video,
    pdf: listing.counts.pdf
  };
  const visibleGroups = listing.groups
    .map((g) => ({ ...g, shown: g.courses.filter((c) => courseMatchesMedia(c, filter)) }))
    .filter((g) => g.shown.length > 0);
  const isLeaf = dirKey.topic !== undefined;

  return (
    <div className="dir-page">
      <nav className="dir-breadcrumbs" aria-label="目錄路徑">
        <button type="button" className="dir-crumb" onClick={onGoHome}>
          首頁
        </button>
        {listing.crumbs.map((crumb, i) => {
          const last = i === listing.crumbs.length - 1;
          return (
            <React.Fragment key={buildDirPath(crumb.key)}>
              <span className="dir-crumb-sep" aria-hidden="true">
                ›
              </span>
              {last ? (
                <span className="dir-crumb current" aria-current="page">
                  {crumb.label}
                </span>
              ) : (
                <button type="button" className="dir-crumb" onClick={() => onOpenDirectory(crumb.key, filter)}>
                  {crumb.label}
                </button>
              )}
            </React.Fragment>
          );
        })}
      </nav>

      <header className="dir-header">
        <h1 className="dir-title" id="course-title" tabIndex={-1}>
          {listing.title}
        </h1>
        <p className="dir-summary">
          共 {listing.courses.length} 門課程
          {listing.counts.episodes > 0 && ` · ${listing.counts.episodes} 講`}
          {` · ${listing.counts.audio} 門有音訊 · ${listing.counts.video} 部影音 · ${listing.counts.pdf} 部講義`}
        </p>
      </header>

      {!isLeaf && listing.groups.length > 1 && (
        <section className="dir-children" aria-label={dirKey.sub === undefined ? '子分類' : '主題'}>
          {listing.groups.map((g) => (
            <button
              key={buildDirPath(g.key)}
              type="button"
              className="dir-child-chip"
              onClick={() => onOpenDirectory(g.key, filter)}
              title={`查看「${g.label}」全部 ${g.courses.length} 門課程`}
            >
              <span>{g.label}</span>
              <span className="dir-child-count">{g.courses.length}</span>
            </button>
          ))}
        </section>
      )}

      <div className="dir-filters" role="group" aria-label="依媒體篩選">
        {FILTERS.map((f) => (
          <button
            key={f.id}
            type="button"
            className={`filter-pill ${filter === f.id ? 'active' : ''}`}
            aria-pressed={filter === f.id}
            onClick={() => setFilter(f.id)}
            disabled={f.id !== 'all' && filterCount[f.id] === 0}
          >
            {f.label} {filterCount[f.id]}
          </button>
        ))}
      </div>

      {visibleGroups.length === 0 && <p className="dir-empty">這個目錄沒有符合篩選條件的課程。</p>}

      {visibleGroups.map((g) => (
        <section key={buildDirPath(g.key)} className="dir-group">
          {!isLeaf && (
            <h2 className="dir-group-title">
              <button type="button" className="dir-group-link" onClick={() => onOpenDirectory(g.key, filter)}>
                {g.label}
              </button>
              <span className="dir-group-count">{g.shown.length} 門</span>
            </h2>
          )}
          <ul className="dir-course-list">
            {g.shown.map((c) => (
              <li key={c.id}>
                <button type="button" className="dir-course-row" onClick={() => onSelectCourse(c)}>
                  <span className="dir-course-icon" aria-hidden="true">
                    <Icon name={c.video_path ? 'video' : 'audio'} size={1} />
                  </span>
                  <span className="dir-course-main">
                    <span className="dir-course-name">{c.name}</span>
                    <span className="dir-course-meta">
                      {[c.location, c.time, c.total_episodes ? `${c.total_episodes} 講` : '']
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </span>
                  <span className="dir-course-badges">
                    {c.audio_path && <span className="media-badge audio">音訊</span>}
                    {c.video_path && <span className="media-badge video">影音</span>}
                    {c.pdfs && c.pdfs.length > 0 && <span className="media-badge pdf">講義</span>}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
