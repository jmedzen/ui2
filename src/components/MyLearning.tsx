'use client';

import React, { useMemo, useSyncExternalStore } from 'react';
import type { CourseItem } from '@/types/course';
import type { FavoriteRecord } from '@/lib/playbackStore';
import {
  getCourseActivitiesServerSnapshot,
  getCourseActivitiesSnapshot,
  subscribeCourseActivities,
  type CourseActivity
} from '@/lib/courseProgress';
import ListeningRhythm from './ListeningRhythm';

/** Courses in progress shown on the home page (the newest one is the card above). */
const MAX_IN_PROGRESS = 5;
const MAX_FAVORITES = 6;

interface MyLearningProps {
  courses: CourseItem[];
  favorites: FavoriteRecord[];
  /** Course already shown by the 繼續上次的研讀 card, left out here. */
  excludeCourseId?: number | null;
  onSelectCourse: (course: CourseItem) => void;
  onResume?: (course: CourseItem, filename: string, position: number, next?: boolean) => void;
  nextCourseFor?: (courseId: number) => CourseItem | null;
  onStartCourse?: (course: CourseItem) => void;
  /** Extra blocks rendered inside the section (rhythm, paths). */
  children?: React.ReactNode;
}

function totalFor(activity: CourseActivity, course: CourseItem): number {
  return activity.knownTotal || course.total_episodes || 0;
}

/**
 * 「我的學習」: every course the reader is working through, with how far they
 * are and a one-tap 接續, followed by their favourites.
 *
 * The home page used to show only the single most recent course, so anyone
 * studying two or three courses side by side had to dig each one out of the
 * sidebar tree.
 */
export default function MyLearning({
  courses,
  favorites,
  excludeCourseId,
  onSelectCourse,
  onResume,
  nextCourseFor,
  onStartCourse,
  children
}: MyLearningProps) {
  const activities = useSyncExternalStore(
    subscribeCourseActivities,
    getCourseActivitiesSnapshot,
    getCourseActivitiesServerSnapshot
  );

  const byId = useMemo(() => new Map(courses.map((c) => [c.id, c])), [courses]);

  const inProgress = useMemo(
    () =>
      activities
        .filter((a) => a.courseId !== excludeCourseId && byId.has(a.courseId))
        .slice(0, MAX_IN_PROGRESS),
    [activities, excludeCourseId, byId]
  );

  const favoriteCourses = useMemo(() => {
    const active = new Set(activities.map((a) => a.courseId));
    return favorites
      .filter((f) => !active.has(f.id))
      .map((f) => byId.get(f.id))
      .filter((c): c is CourseItem => Boolean(c))
      .slice(0, MAX_FAVORITES);
  }, [favorites, activities, byId]);

  if (inProgress.length === 0 && favoriteCourses.length === 0 && !children) return null;

  return (
    <section className="my-learning-section" aria-labelledby="my-learning-title">
      <div className="section-header">
        <h2 className="section-title" id="my-learning-title">📿 我的學習</h2>
        <span className="section-subtitle">正在研讀的課程與收藏，紀錄只存在這台裝置（可在設定中備份）</span>
      </div>

      <ListeningRhythm />

      {children}

      {inProgress.length > 0 && (
        <ul className="my-learning-list">
          {inProgress.map((activity) => {
            const course = byId.get(activity.courseId) as CourseItem;
            const total = totalFor(activity, course);
            const done = total > 0 && activity.finished >= total;
            const percent = total > 0 ? Math.min(100, Math.round((activity.finished / total) * 100)) : 0;
            return (
              <li key={course.id} className="my-learning-item">
                <button
                  type="button"
                  className="my-learning-name"
                  onClick={() => onSelectCourse(course)}
                  title="打開這門課程"
                >
                  {course.name}
                </button>
                <span className="my-learning-meta">
                  {done
                    ? `✓ 全部 ${total} 集已聽完`
                    : total > 0
                      ? `已聽完 ${activity.finished} / ${total} 集`
                      : `已聽完 ${activity.finished} 集`}
                </span>
                {total > 0 && (
                  <span
                    className="my-learning-bar"
                    role="progressbar"
                    aria-label={`《${course.name}》已聽完的比例`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={percent}
                  >
                    <span style={{ width: `${percent}%` }} />
                  </span>
                )}
                {done && onStartCourse && nextCourseFor?.(course.id) && (
                  <button
                    type="button"
                    className="home-action-btn secondary my-learning-resume"
                    onClick={() => onStartCourse(nextCourseFor(course.id) as CourseItem)}
                    title={nextCourseFor(course.id)?.name}
                  >
                    ▶ 下一部
                  </button>
                )}
                {!done && onResume && (
                  <button
                    type="button"
                    className="home-action-btn secondary my-learning-resume"
                    onClick={() =>
                      activity.resume.kind === 'position'
                        ? onResume(course, activity.resume.filename, activity.resume.position)
                        : onResume(course, activity.resume.filename, 0, true)
                    }
                    aria-label={`接續《${course.name}》`}
                  >
                    ▶ 接續
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {favoriteCourses.length > 0 && (
        <div className="my-learning-favorites">
          <span className="my-learning-favorites-label">★ 收藏</span>
          {favoriteCourses.map((course) => (
            <button
              key={course.id}
              type="button"
              className="division-chip"
              onClick={() => onSelectCourse(course)}
            >
              {course.name}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
