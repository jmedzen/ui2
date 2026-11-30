/**
 * What the course page says about a course before the episode list: a level
 * suggestion, where it sits in a learning path, and a short guide.
 */
import type { CourseItem } from '@/types/course';
import { COURSE_GUIDES } from '@/data/courseGuides';
import { LEARNING_PATHS } from './learningPaths';

export type CourseLevel = '入門' | '進階' | '深入';

export interface CourseGuide {
  level: CourseLevel;
  /** Why that level, in a few words. */
  levelNote: string;
  /** 「初學入門 路徑第 3 步」 when the course is a path step. */
  pathNote: string | null;
  /** Editor's guide, else the catalog comment when it reads as prose. */
  text: string | null;
}

/**
 * A rough level from the catalog section and length: talks and stories are
 * an easy start, sutra commentaries take more background, and the treatises
 * (攝大乘論, 瑜伽師地論 …) assume both.
 */
export function courseLevel(course: CourseItem): { level: CourseLevel; note: string } {
  const section = `${course.main_menu_title || ''} ${course.sub_menu_title || ''}`;
  const episodes = course.total_episodes || 0;
  if (/論藏|瑜伽師地論|釋論/.test(section) || /論/.test(course.name) && /經論/.test(section)) {
    return { level: '深入', note: '論典，建議先有經典與基礎教理的基礎' };
  }
  if (/經藏|解經/.test(section)) {
    return episodes > 0 && episodes <= 12
      ? { level: '入門', note: '篇幅較短的經典講解' }
      : { level: '進階', note: '經典逐句講解，篇幅較長' };
  }
  if (/止觀|禪修/.test(section)) {
    return episodes > 0 && episodes <= 6
      ? { level: '入門', note: '禪修入門開示' }
      : { level: '進階', note: '系統的止觀修學' };
  }
  return { level: '入門', note: '開示與法語，適合隨時聽聞' };
}

function commentAsGuide(comment: string | null | undefined): string | null {
  const text = (comment || '').trim();
  if (!text || /^https?:\/\//i.test(text) || /^[\w./:-]+$/.test(text)) return null;
  return text;
}

export function courseGuide(course: CourseItem): CourseGuide {
  const { level, note } = courseLevel(course);
  let pathNote: string | null = null;
  for (const path of LEARNING_PATHS) {
    const i = path.steps.indexOf(course.id);
    if (i >= 0) {
      pathNote = `「${path.title.replace(/^\S+\s/, '')}」路徑第 ${i + 1} 步`;
      break;
    }
  }
  return {
    level,
    levelNote: note,
    pathNote,
    text: COURSE_GUIDES[course.id] ?? commentAsGuide(course.comment)
  };
}
