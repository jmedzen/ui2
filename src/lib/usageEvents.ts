/**
 * The anonymous usage events the site counts (learning audit item 16).
 *
 * Shared by the browser helper and the /api/stats route, so an event name the
 * server does not know is never sent and never stored. Each is a bare counter
 * per day: nothing about who, which course or which episode is recorded.
 */
export const USAGE_EVENTS = {
  visit: '每日造訪裝置數',
  resume_home: '首頁「接續播放」',
  resume_course: '課程頁「接續／繼續」',
  episode_complete: '聽完一集',
  course_complete: '聽完整門課程',
  series_next: '接著聽下一卷',
  pdf_follow: '打開音訊+講義對照',
  note_add: '新增書籤筆記',
  backup_export: '下載學習紀錄備份',
  backup_import: '從備份還原',
  sync_enable: '啟用跨裝置同步',
  path_start: '開始入門路徑',
  offline_download: '下載供離線收聽',
  search_no_result: '搜尋找不到結果'
} as const;

export type UsageEvent = keyof typeof USAGE_EVENTS;

export function isUsageEvent(value: unknown): value is UsageEvent {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(USAGE_EVENTS, value);
}

/** The Asia/Taipei calendar day (UTC+8, no DST) as YYYY-MM-DD. */
export function taipeiDay(nowMs: number = Date.now()): string {
  return new Date(nowMs + 8 * 3600_000).toISOString().slice(0, 10);
}
