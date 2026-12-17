'use client';

import React, { useMemo, useSyncExternalStore } from 'react';
import type { CourseItem } from '@/types/course';
import {
  getCourseActivitiesServerSnapshot,
  getCourseActivitiesSnapshot,
  subscribeCourseActivities
} from '@/lib/courseProgress';
import {
  LEARNING_PATHS,
  findPath,
  getChosenPathServerSnapshot,
  getChosenPathSnapshot,
  pathProgress,
  setChosenPath,
  subscribeChosenPath,
  type LearningPath
} from '@/lib/learningPaths';
import { trackEvent } from '@/lib/usageStats';

interface LearningPathsProps {
  courses: CourseItem[];
  onSelectCourse: (course: CourseItem) => void;
  /** Opens a course and plays from where it should start. */
  onStartCourse?: (course: CourseItem) => void;
}

/**
 * 「從這裡開始」: three suggested paths for someone who does not know where
 * to begin; once one is chosen, 「第 k / n 步」 and the course to study next.
 */
export default function LearningPaths({ courses, onSelectCourse, onStartCourse }: LearningPathsProps) {
  const chosen = useSyncExternalStore(subscribeChosenPath, getChosenPathSnapshot, getChosenPathServerSnapshot);
  const activities = useSyncExternalStore(
    subscribeCourseActivities,
    getCourseActivitiesSnapshot,
    getCourseActivitiesServerSnapshot
  );
  const path = findPath(chosen?.id);
  const progress = useMemo(
    () => (path ? pathProgress(path, courses, activities) : null),
    [path, courses, activities]
  );

  const open = (course: CourseItem, start: boolean) => {
    if (start && onStartCourse) onStartCourse(course);
    else onSelectCourse(course);
  };

  const choose = (p: LearningPath) => {
    setChosenPath(p.id);
    trackEvent('path_start');
    const first = pathProgress(p, courses, activities);
    const step = first.steps[first.current >= 0 ? first.current : 0];
    if (step) open(step.course, step.state === 'todo');
  };

  if (progress && progress.steps.length > 0) {
    const { steps, done, current } = progress;
    const step = current >= 0 ? steps[current] : null;
    return (
      <section className="learning-path-section" aria-labelledby="learning-path-title">
        <div className="section-header">
          <h2 className="section-title" id="learning-path-title">{progress.path.title}路徑</h2>
          <span className="section-subtitle">
            {step ? `第 ${current + 1} / ${steps.length} 步` : `✓ ${steps.length} 步全部完成`}
            {done > 0 && step ? `，已完成 ${done} 步` : ''}
          </span>
        </div>

        <ol className="learning-path-steps">
          {steps.map((s, i) => (
            <li key={s.course.id} className={`learning-path-step ${s.state} ${i === current ? 'current' : ''}`}>
              <button type="button" onClick={() => onSelectCourse(s.course)} title="打開這門課程">
                <span className="learning-path-mark" aria-hidden="true">
                  {s.state === 'done' ? '✓' : i + 1}
                </span>
                <span className="learning-path-name">{s.course.name}</span>
                <span className="learning-path-meta">
                  {s.state === 'done'
                    ? '已聽完'
                    : s.state === 'started'
                      ? s.total > 0
                        ? `${s.finished} / ${s.total} 集`
                        : '研讀中'
                      : s.course.total_episodes
                        ? `${s.course.total_episodes} 集`
                        : ''}
                </span>
              </button>
            </li>
          ))}
        </ol>

        <div className="learning-path-actions">
          {step && (
            <button
              type="button"
              className="home-action-btn primary"
              onClick={() => open(step.course, step.state === 'todo')}
              title={step.course.name}
            >
              {step.state === 'todo' ? `▶ 開始第 ${current + 1} 步` : `▶ 繼續第 ${current + 1} 步`}
              <span className="learning-path-step-name">《{step.course.name}》</span>
            </button>
          )}
          <button type="button" className="home-action-btn secondary" onClick={() => setChosenPath('')}>
            換一條路徑
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="learning-path-section" aria-labelledby="learning-path-title">
      <div className="section-header">
        <h2 className="section-title" id="learning-path-title">從這裡開始</h2>
        <span className="section-subtitle">不知道從哪一部聽起？選一條路徑，依序研讀</span>
      </div>
      <div className="learning-path-cards">
        {LEARNING_PATHS.map((p) => {
          const count = pathProgress(p, courses, []).steps.length;
          if (count === 0) return null;
          return (
            <div key={p.id} className="learning-path-card">
              <h3 className="learning-path-card-title">{p.title}</h3>
              <p className="learning-path-card-desc">{p.summary}</p>
              <button type="button" className="home-action-btn secondary" onClick={() => choose(p)}>
                開始這條路徑（{count} 步）
              </button>
            </div>
          );
        })}
      </div>
    </section>
  );
}
