'use client';

import React, { useMemo, useSyncExternalStore } from 'react';
import {
  getListenLogServerSnapshot,
  getListenLogSnapshot,
  getRhythmHiddenSnapshot,
  setRhythmHidden,
  subscribeListening,
  summarizeRhythm
} from '@/lib/listeningStats';
import { useDayIndex } from '@/lib/useDailyPicks';

/**
 * A quiet weekly rhythm: minutes listened this week and a row of 30 days.
 * No streaks to break and no targets; it can be hidden here or in 設定.
 */
export default function ListeningRhythm() {
  const log = useSyncExternalStore(subscribeListening, getListenLogSnapshot, getListenLogServerSnapshot);
  const hidden = useSyncExternalStore(subscribeListening, getRhythmHiddenSnapshot, () => true);
  // Re-summarise when the day rolls over; the day index is the clock read.
  const dayIndex = useDayIndex();
  const rhythm = useMemo(() => summarizeRhythm(log, dayIndex * 86400_000 + 43_200_000), [log, dayIndex]);

  if (hidden || rhythm.activeDays === 0) return null;

  return (
    <div className="listening-rhythm">
      <p className="listening-rhythm-text">
        🌿 這 7 天聽法 <strong>{rhythm.weekMinutes}</strong> 分鐘
        {rhythm.lastWeekMinutes > 0 && `（前 7 天 ${rhythm.lastWeekMinutes} 分鐘）`}
        ，近 30 天有 {rhythm.activeDays} 天聞法
        <button
          type="button"
          className="listening-rhythm-hide"
          onClick={() => setRhythmHidden(true)}
          title="不顯示聽法節奏（可在設定的「學習紀錄」重新開啟）"
        >
          隱藏
        </button>
      </p>
      <div className="listening-rhythm-days" role="img" aria-label={`近 30 天有 ${rhythm.activeDays} 天聽法`}>
        {rhythm.days.map((d) => (
          <span
            key={d.day}
            className={`listening-rhythm-day ${d.minutes >= 30 ? 'full' : d.minutes > 0 ? 'some' : ''}`}
            title={`${d.day.slice(5).replace('-', '/')}：${d.minutes} 分鐘`}
          />
        ))}
      </div>
    </div>
  );
}
